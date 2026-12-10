// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { h, nextTick, ref } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import ToolPane from '../components/ToolPane.vue';
import { ALWAYS_SHOW_SECTION_ACTIONS } from '../components/sidebar-section';
import { TOOLS_DOCK, type ToolsDockPanes } from '../components/tools-dock';
import { shellI18n } from '../i18n';

const mounted: VueWrapper[] = [];
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.restoreAllMocks();
});

// The dock showing the pane split, the pane with a title of its own.
function splitDock(): ToolsDockPanes {
  return {
    placement: () => ({ kind: 'split', order: 1, size: 120, sash: { value: 120, min: 64, max: 384, disabled: false } }),
    paneId: (tool) => `pane-${tool}`,
    tabId: (tool) => `tab-${tool}`,
    setCount: vi.fn(),
    openSplitMenu: vi.fn(async () => {}),
    openMenu: vi.fn(async () => undefined),
    unsplit: vi.fn(),
    focusTab: vi.fn(),
    focusAfter: vi.fn(),
    startPaneResize: vi.fn(),
    resizePane: vi.fn(),
    commitPaneResize: vi.fn(),
  };
}

function mountSection(options: { collapsed?: boolean; always?: boolean } = {}) {
  const always = ref(options.always ?? false);
  const wrapper = mount(ToolPane, {
    props: { tool: 'files', collapsed: options.collapsed ?? false },
    slots: {
      actions: () => h('button', { type: 'button', 'data-testid': 'action' }, 'Refresh'),
      default: () => h('input', { 'data-testid': 'body-input' }),
    },
    global: { plugins: [shellI18n], provide: { [ALWAYS_SHOW_SECTION_ACTIONS as symbol]: always } },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  const actions = () => wrapper.get<HTMLElement>('[data-testid="sidebar-section-actions"]').element;
  const shown = () => actions().style.display !== 'none';
  return { wrapper, always, shown, section: () => wrapper.get('section') };
}

// VS Code's paneview.css rule: hover or focus anywhere in the expanded pane shows the header actions.
describe('ToolPane title actions', () => {
  it('take no space at rest, so the title reads in full', () => {
    const { shown, wrapper } = mountSection();
    expect(shown()).toBe(false);
    expect(wrapper.get('[data-testid="sidebar-section-title"]').text()).toBe('Files');
  });

  it('render no bar for a pane without actions, so a hover never takes the header\'s gap from the title', async () => {
    const wrapper = mount(ToolPane, { props: { tool: 'graph', collapsed: false }, global: { plugins: [shellI18n], provide: { [ALWAYS_SHOW_SECTION_ACTIONS as symbol]: ref(true) } } });
    mounted.push(wrapper);
    await wrapper.get('section').trigger('pointerenter');
    expect(wrapper.find('[data-testid="sidebar-section-actions"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="sidebar-section-title"]').text()).toBe('Graph');
  });

  // Chromium drops the dock body's reading-flow order for Tab while an animation runs on an element nested inside a flex item
  // of a pane's header, so the actions, whose reveal animates, are the header's own child.
  it('reveal as a child of the header itself, so Tab keeps the dock\'s drawn order while they fade in', () => {
    const { wrapper } = mountSection();
    const actions = wrapper.get('[data-testid="sidebar-section-actions"]');
    expect(actions.element.parentElement).toBe(wrapper.get('[data-testid="sidebar-section-header"]').element);
    expect(actions.classes()).toContain('d-actions-in');
  });

  it('show while the pane is hovered, body included', async () => {
    const { shown, section } = mountSection();
    await section().trigger('pointerenter');
    expect(shown()).toBe(true);
    await section().trigger('pointerleave');
    expect(shown()).toBe(false);
  });

  it('show while focus is within the pane, so Tab from its body reaches them', async () => {
    const { shown, wrapper } = mountSection();
    wrapper.get<HTMLInputElement>('[data-testid="body-input"]').element.focus();
    await nextTick();
    expect(shown()).toBe(true);
    wrapper.get<HTMLButtonElement>('[data-testid="action"]').element.focus();
    await nextTick();
    expect(shown()).toBe(true);
    wrapper.get<HTMLInputElement>('[data-testid="body-input"]').element.focus();
    await nextTick();
    expect(shown()).toBe(true);
    const outside = document.createElement('button');
    document.body.append(outside);
    outside.focus();
    await nextTick();
    expect(shown()).toBe(false);
    outside.remove();
  });

  it('hide when focus leaves the page, unless a popup a title action opened is still up', async () => {
    const { shown, wrapper } = mountSection();
    const action = wrapper.get<HTMLButtonElement>('[data-testid="action"]').element;
    action.focus();
    await nextTick();
    expect(shown()).toBe(true);
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    window.dispatchEvent(new Event('blur'));
    await nextTick();
    expect(shown()).toBe(false);

    hasFocus.mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    await nextTick();
    expect(shown()).toBe(true);
    let close!: () => void;
    const held = (wrapper.vm as unknown as { holdActions: (popup: Promise<void>) => Promise<void> }).holdActions(new Promise<void>((resolve) => { close = resolve; }));
    hasFocus.mockReturnValue(false);
    window.dispatchEvent(new Event('blur'));
    await nextTick();
    expect(shown()).toBe(true);
    close();
    await held;
    await nextTick();
    expect(shown()).toBe(false);
  });

  it('stay hidden while collapsed, whether hovered, focused or set to always show', async () => {
    const { shown, section, wrapper, always } = mountSection({ collapsed: true });
    await section().trigger('pointerenter');
    wrapper.get<HTMLInputElement>('[data-testid="body-input"]').element.focus();
    always.value = true;
    await nextTick();
    expect(shown()).toBe(false);
  });

  it('show whenever expanded with the setting on, and follow it live', async () => {
    const { shown, always } = mountSection({ always: true });
    expect(shown()).toBe(true);
    always.value = false;
    await nextTick();
    expect(shown()).toBe(false);
  });
});

// A wallpapered sidebar is see-through, so neither the chip nor the actions over it may paint a ground.
describe('ToolPane chip under the title actions', () => {
  type Observed = { callback: ResizeObserverCallback; target: Element };
  function mountChip(dock?: ToolsDockPanes) {
    const observed: Observed[] = [];
    vi.stubGlobal('ResizeObserver', class {
      private readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) { this.callback = callback; }
      observe(target: Element): void { observed.push({ callback: this.callback, target }); }
      unobserve(): void {}
      disconnect(): void {}
    });
    const wrapper = mount(ToolPane, {
      props: { tool: 'files', collapsed: false, hasChip: true },
      slots: { chip: '<button data-testid="chip">fix-login</button>', actions: '<button data-testid="action">New file</button>' },
      global: { plugins: [shellI18n], provide: dock ? { [TOOLS_DOCK as symbol]: dock } : {} },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    const resize = (testid: string, width: number): void => {
      const target = wrapper.get(`[data-testid="${testid}"]`).element;
      const entry = { target, contentRect: { width }, borderBoxSize: [{ inlineSize: width }] } as unknown as ResizeObserverEntry;
      for (const each of observed.filter((one) => one.target === target)) each.callback([entry], {} as ResizeObserver);
    };
    return { wrapper, resize, cell: () => wrapper.get<HTMLElement>('[data-testid="sidebar-section-chip-slot"]'), actions: () => wrapper.get('[data-testid="sidebar-section-actions"]'), chip: () => wrapper.get('[data-testid="sidebar-section-chip"]') };
  }
  afterEach(() => vi.unstubAllGlobals());

  it('masks the chip under the shown actions by their measured width, and paints no surface on either', async () => {
    const { wrapper, resize, cell, actions, chip } = mountChip();
    expect(cell().classes().some((name) => name.startsWith('mask-'))).toBe(false);
    await wrapper.get('section').trigger('pointerenter');
    resize('sidebar-section-actions', 72);
    await nextTick();
    expect(cell().classes().filter((name) => name.startsWith('mask-'))).toEqual(['mask-[linear-gradient(to_left,transparent_calc(var(--actions-w)-1rem),black_var(--actions-w))]']);
    expect(cell().element.style.getPropertyValue('--actions-w')).toBe('72px');
    for (const element of [cell(), actions(), chip()]) {
      expect(element.classes().filter((name) => /--d-(panel|bg|pane-)|(^|:)(bg|from|via|to)-/.test(name))).toEqual([]);
    }
  });

  it('hides the actions over a chip that is pointed at or focused, and shows the chip whole', async () => {
    const { wrapper, resize, cell, actions, chip } = mountChip();
    await wrapper.get('section').trigger('pointerenter');
    resize('sidebar-section-chip-cell', 160);
    resize('sidebar-section-chip', 120);
    resize('sidebar-section-actions', 72);
    await chip().trigger('pointerenter');
    expect(actions().classes()).toContain('opacity-0');
    expect(actions().classes()).not.toContain('*:pointer-events-auto');
    expect(cell().classes().some((name) => name.startsWith('mask-'))).toBe(false);
    await chip().trigger('pointerleave');
    expect(actions().classes()).toContain('*:pointer-events-auto');
    expect(actions().classes()).not.toContain('opacity-0');
  });

  // Focus stays on a chip after its menu closes; hiding the actions for that focus alone left them out of the pointer's reach.
  it('hides the actions for a focused chip only while the pointer is not in the header', async () => {
    const { wrapper, resize, actions, chip } = mountChip();
    const header = wrapper.get('[data-testid="sidebar-section-header"]');
    await nextTick();
    resize('sidebar-section-chip-cell', 160);
    resize('sidebar-section-chip', 120);
    resize('sidebar-section-actions', 72);
    await chip().trigger('focusin');
    expect(actions().classes()).toContain('opacity-0');

    await wrapper.get('section').trigger('pointerenter');
    await header.trigger('pointerenter');
    expect(actions().classes()).not.toContain('opacity-0');
    expect(actions().classes()).toContain('*:pointer-events-auto');

    await chip().trigger('pointerenter');
    expect(actions().classes()).toContain('opacity-0');
    await chip().trigger('pointerleave');
    await header.trigger('pointerleave');
    expect(actions().classes()).toContain('opacity-0');
  });

  // The actions' box starts with 1.375rem of padding, where the chip's fade runs: a chip that ends there is under no button.
  it('keeps the actions shown over a pointed-at chip that reaches only into their leading padding', async () => {
    const { wrapper, resize, cell, actions, chip } = mountChip();
    await wrapper.get('section').trigger('pointerenter');
    resize('sidebar-section-chip-cell', 182);
    resize('sidebar-section-actions', 156);
    resize('sidebar-section-chip', 46);
    await chip().trigger('pointerenter');
    expect(actions().classes()).not.toContain('opacity-0');
    expect(cell().classes().some((name) => name.startsWith('mask-'))).toBe(false);
    resize('sidebar-section-chip', 49);
    await nextTick();
    expect(actions().classes()).toContain('opacity-0');
  });

  // A split header: Unsplit's 22px, the title's 13px icon, two 6px gaps, the chip's 20px head and the actions' 22px lead.
  it('folds the actions the header has no room for past the chip\'s head and their leading padding into More Actions…', async () => {
    const { wrapper, resize } = mountChip(splitDock());
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const width = this.getAttribute('data-testid') === 'tool-pane-unsplit' || this.getAttribute('data-testid') === 'action' ? 22 : 0;
      return { width, height: 0, x: 0, y: 0, top: 0, left: 0, right: width, bottom: 0, toJSON: () => ({}) } as DOMRect;
    });
    await wrapper.get('section').trigger('pointerenter');
    await nextTick();
    resize('sidebar-section-header', 110);
    await nextTick();
    expect(wrapper.find('[data-testid="tool-pane-overflow"]').exists()).toBe(true);
    resize('sidebar-section-header', 111);
    await nextTick();
    expect(wrapper.find('[data-testid="tool-pane-overflow"]').exists()).toBe(false);
  });

  it('keeps the actions shown beside a pointed-at chip too short to reach under them', async () => {
    const { wrapper, resize, actions, chip } = mountChip();
    await wrapper.get('section').trigger('pointerenter');
    resize('sidebar-section-chip-cell', 260);
    resize('sidebar-section-chip', 80);
    resize('sidebar-section-actions', 72);
    await chip().trigger('pointerenter');
    expect(actions().classes()).not.toContain('opacity-0');
  });
});

// VS Code's action bar: the title's text gives way to the actions, and those the header cannot hold beside the title's icon fold,
// from the end, under More Actions…, so they never push Unsplit past the header's end, where the sidebar's sash lies.
describe('ToolPane actions with too little room', () => {
  type Observed = { callback: ResizeObserverCallback; target: Element };
  const LABELS = ['View as Tree', 'Commit', 'Refresh', 'Views and More Actions…'];
  // A split header holds Unsplit's 22px, the title's 13px icon, a spacer and the actions, 6px apart: 53px beside the actions.
  const BESIDE = 53;
  function mountSplit(initial: readonly string[] = LABELS, widths: Readonly<Record<string, number>> = {}) {
    const observed: Observed[] = [];
    vi.stubGlobal('ResizeObserver', class {
      private readonly callback: ResizeObserverCallback;
      constructor(callback: ResizeObserverCallback) { this.callback = callback; }
      observe(target: Element): void { observed.push({ callback: this.callback, target }); }
      unobserve(): void {}
      disconnect(): void {}
    });
    // px each labelled button draws, an action's or Unsplit's: 22 unless given
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const label = this.getAttribute('aria-label');
      const width = label === null ? 0 : widths[label] ?? 22;
      return { width, height: 0, x: 0, y: 0, top: 0, left: 0, right: width, bottom: 0, toJSON: () => ({}) } as DOMRect;
    });
    const labels = ref<readonly string[]>(initial);
    const clicked: string[] = [];
    const dock = splitDock();
    const openMenu = vi.mocked(dock.openMenu);
    const wrapper = mount(ToolPane, {
      props: { tool: 'scm', collapsed: false },
      slots: { actions: () => labels.value.map((label) => h('button', { type: 'button', 'aria-label': label, onClick: () => clicked.push(label) })) },
      global: { plugins: [shellI18n], provide: { [ALWAYS_SHOW_SECTION_ACTIONS as symbol]: ref(true), [TOOLS_DOCK as symbol]: dock } },
      attachTo: document.body,
    });
    mounted.push(wrapper);
    // `width` px of header content
    const resize = async (width: number): Promise<void> => {
      // useResizeObserver observes its target after the mount's tick
      await nextTick();
      const target = wrapper.get('[data-testid="sidebar-section-header"]').element;
      const entry = { target, contentRect: { width }, borderBoxSize: [{ inlineSize: width }] } as unknown as ResizeObserverEntry;
      for (const each of observed.filter((one) => one.target === target)) each.callback([entry], {} as ResizeObserver);
      await flushPromises();
    };
    const overflow = () => wrapper.find('[data-testid="tool-pane-overflow"]');
    const bar = () => wrapper.get('[data-testid="sidebar-section-actions-bar"]');
    return { wrapper, labels, resize, overflow, bar, openMenu, clicked };
  }
  afterEach(() => vi.unstubAllGlobals());

  it('sums each action\'s own width and gaps, so a wide action folds nothing while all fit, and the rest only as far as needed', async () => {
    const { resize, overflow, bar } = mountSplit(LABELS, { Commit: 60 });
    // 22 + 60 + 22 + 22 and three 6px gaps
    await resize(BESIDE + 144);
    expect(overflow().exists()).toBe(false);
    expect(bar().classes().some((name) => name.includes('nth-child'))).toBe(false);
    await resize(BESIDE + 143);
    expect(bar().classes()).toEqual(expect.arrayContaining(['[&>:nth-child(n+3)]:invisible', '[&>:nth-child(n+3)]:absolute']));
    expect(overflow().exists()).toBe(true);
  });

  it('hands focus from an action that folds to More Actions…, and leaves focus on an action that stays', async () => {
    const { wrapper, resize, overflow } = mountSplit();
    await resize(BESIDE + 106);
    const action = (label: string) => wrapper.get<HTMLButtonElement>(`[aria-label="${label}"]`).element;
    action('Refresh').focus();
    await resize(BESIDE + 50);
    expect(document.activeElement).toBe(overflow().element);

    await resize(BESIDE + 106);
    action('View as Tree').focus();
    await resize(BESIDE + 50);
    expect(document.activeElement).toBe(action('View as Tree'));
  });

  it('hands focus from More Actions… to the last action when the header widens until every action fits', async () => {
    const { wrapper, resize, overflow } = mountSplit();
    await resize(BESIDE + 50);
    (overflow().element as HTMLElement).focus();
    await resize(201);
    expect(overflow().exists()).toBe(false);
    expect(document.activeElement).toBe(wrapper.get('[aria-label="Views and More Actions…"]').element);
  });

  it('shows all four Source control actions in a split header at the default width, the title giving way', async () => {
    const { resize, overflow } = mountSplit();
    // the 264px default sidebar's pane header, less its ps-2 pe-1.5
    await resize(201);
    expect(overflow().exists()).toBe(false);
  });

  it('measures again when its actions change', async () => {
    const { labels, resize, overflow } = mountSplit(['Refresh', 'Fetch']);
    await resize(BESIDE + 50);
    expect(overflow().exists()).toBe(false);
    labels.value = ['Go to Current', 'Refresh', 'Fetch'];
    await flushPromises();
    expect(overflow().exists()).toBe(true);
  });

  // 22px buttons 6px apart: 50px holds one action and More Actions…
  it('keeps the actions that fit and folds the rest under More Actions…, which runs the one picked', async () => {
    const { resize, overflow, bar, openMenu, clicked } = mountSplit();
    await resize(BESIDE + 50);
    expect(bar().classes()).toEqual(expect.arrayContaining(['[&>:nth-child(n+2)]:invisible', '[&>:nth-child(n+2)]:absolute']));
    expect(overflow().attributes()).toMatchObject({ 'aria-haspopup': 'menu', 'aria-label': 'More Actions…', 'aria-expanded': 'false' });
    openMenu.mockResolvedValueOnce('1');
    await overflow().trigger('click');
    await flushPromises();
    expect(openMenu.mock.calls[0]![0].items).toEqual([
      { kind: 'item', id: '0', label: 'Commit' },
      { kind: 'item', id: '1', label: 'Refresh' },
      { kind: 'item', id: '2', label: 'Views and More Actions…' },
    ]);
    expect(clicked).toEqual(['Refresh']);
  });

  it('shows every action with no overflow while all fit, and only More Actions… with room for one button', async () => {
    const { resize, overflow, bar } = mountSplit();
    await resize(BESIDE + 106);
    expect(overflow().exists()).toBe(false);
    expect(bar().classes().some((name) => name.includes('nth-child'))).toBe(false);
    await resize(BESIDE + 30);
    expect(bar().classes()).toContain('[&>:nth-child(n+1)]:invisible');
    expect(overflow().exists()).toBe(true);
  });

  it('counts no action its own rule hides, and lists it under More Actions… with the folded ones', async () => {
    const { wrapper, resize, overflow, openMenu } = mountSplit(['Go to Current', 'Refresh', 'Fetch', 'Pull']);
    wrapper.get<HTMLElement>('[aria-label="Pull"]').element.style.display = 'none';
    await resize(BESIDE + 78);
    expect(overflow().exists()).toBe(false);
    await resize(BESIDE + 77);
    await overflow().trigger('click');
    await flushPromises();
    expect(openMenu.mock.calls[0]![0].items.map((item) => (item.kind === 'item' ? item.label : ''))).toEqual(['Refresh', 'Fetch', 'Pull']);
  });

  it('lets the title give way to the actions, which keep their width past a spacer, and never folds Unsplit', () => {
    const { wrapper } = mountSplit();
    const header = wrapper.get('[data-testid="sidebar-section-header"]').element;
    const actions = wrapper.get('[data-testid="sidebar-section-actions"]');
    expect(actions.classes()).toContain('shrink-0');
    expect(actions.element.previousElementSibling?.classList).toContain('flex-1');
    expect(wrapper.get('[data-testid="tool-pane-heading"]').classes()).toEqual(expect.arrayContaining(['min-w-0', 'shrink']));
    expect(wrapper.get('[data-testid="tool-pane-unsplit"]').element.parentElement).toBe(header);
  });
});
