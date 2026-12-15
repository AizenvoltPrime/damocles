// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, inject } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { DEFAULT_GRID_LAYOUT, type ShellGridLayout, type ShellProject, type ShellState } from '../../preload/shell-channels';
import type { OverlayAnswer } from '../../preload/overlay-channels';
import { LAYOUT_SETTLED_EVENT } from '../content-bounds';
import { GRID_CONTEXT, type GridContext } from '../layout/grid-context';
import LayoutGrid from '../layout/LayoutGrid.vue';
import { editorPaneElement } from '../editor/editor-pane-element';
import Sash from '../layout/Sash.vue';
import { shellI18n } from '../i18n';
import { STATE, fakeShellApi } from './fakes';

// The editor beside the chat and the terminal below: both sashes show.
const WITH_TERMINAL: ShellState = { ...STATE, layout: { ...STATE.layout, grid: { ...DEFAULT_GRID_LAYOUT, visible: { editor: true, terminal: true } } } };

let wrapper: VueWrapper | undefined;
afterEach(() => {
  wrapper?.unmount();
  vi.restoreAllMocks();
  document.documentElement.removeAttribute('data-reduced-motion');
  Reflect.deleteProperty(document.documentElement, 'offsetWidth');
});

function mountGrid(state: ShellState = WITH_TERMINAL) {
  const api = fakeShellApi();
  wrapper = mount(LayoutGrid, {
    props: { api, state, focusOverlay: false, sidebarSliding: false },
    global: { plugins: [shellI18n], stubs: { transition: true, TerminalPane: true, PaneGrip: true } },
  });
  const sash = wrapper.findAllComponents(Sash).find((candidate) => candidate.props('orientation') === 'horizontal')!;
  const style = (): CSSStyleDeclaration => (wrapper!.get('[data-testid="layout-grid"]').element as HTMLElement).style;
  return { api, sash, style };
}

describe('layout grid sashes', () => {
  it('keeps the size a pointer drag released at, and reports only the grid sizes', async () => {
    const { api, sash, style } = mountGrid();
    sash.vm.$emit('start');
    sash.vm.$emit('resize', 400);
    await wrapper!.vm.$nextTick();
    expect(style().gridTemplateRows).toContain('400px');
    expect(style().transition).toBe('none');

    sash.vm.$emit('commit');
    await wrapper!.vm.$nextTick();
    expect(style().gridTemplateRows).toContain('400px');
    expect(api.reportGridSizes).toHaveBeenCalledWith({ sideWidth: DEFAULT_GRID_LAYOUT.sideWidth, bottomHeight: 400 }, { projectKey: 'p1', chatId: 'c1' });
    expect(api.reportSidebarLayout).not.toHaveBeenCalled();
  });

  it('glides a keyboard step and keeps it', async () => {
    const { api, sash, style } = mountGrid();
    sash.vm.$emit('resize', 300);
    sash.vm.$emit('commit');
    await wrapper!.vm.$nextTick();
    expect(style().gridTemplateRows).toContain('300px');
    expect(style().transition).toContain('grid-template-rows');
    expect(api.reportGridSizes).toHaveBeenLastCalledWith({ sideWidth: DEFAULT_GRID_LAYOUT.sideWidth, bottomHeight: 300 }, { projectKey: 'p1', chatId: 'c1' });
  });

  // A push main made for another reason carries the sizes it stored earlier; only a layout main replaced itself resets them.
  it('ignores older sizes in a state push and takes main\'s sizes when main replaced the layout', async () => {
    const { sash, style } = mountGrid();
    sash.vm.$emit('start');
    sash.vm.$emit('resize', 400);
    sash.vm.$emit('commit');
    await wrapper!.vm.$nextTick();

    await wrapper!.setProps({ state: { ...WITH_TERMINAL, layout: { ...WITH_TERMINAL.layout, grid: { ...WITH_TERMINAL.layout.grid } } } });
    expect(style().gridTemplateRows).toContain('400px');

    const reset = { ...WITH_TERMINAL.layout.grid, bottomHeight: 250 };
    await wrapper!.setProps({ state: { ...WITH_TERMINAL, layout: { ...WITH_TERMINAL.layout, grid: reset }, layoutRevision: 1 } });
    expect(style().gridTemplateRows).toContain('250px');
  });

  // The browser starts a transition only from the style it last computed, so the new sizes must reach a forced style flush
  // (the document's offsetWidth read) while the grid still says transition: none.
  it('a chat switch applies new sizes with no transition; a reset still glides', async () => {
    stubSlotRects();
    const animate = vi.fn(() => ({ finished: Promise.resolve() }) as unknown as Animation);
    Object.defineProperty(HTMLElement.prototype, 'animate', { value: animate, configurable: true, writable: true });
    const { style } = mountGrid();
    const element = wrapper!.get('[data-testid="layout-grid"]').element as HTMLElement;
    const flushed: Array<{ transition: string; rows: string }> = [];
    Object.defineProperty(document.documentElement, 'offsetWidth', { configurable: true, get: () => { flushed.push({ transition: element.style.transition, rows: element.style.gridTemplateRows }); return 1000; } });

    const switchTo = (chatId: string, grid: ShellGridLayout, layoutRevision: number): ShellState =>
      ({ ...WITH_TERMINAL, selected: { projectKey: 'p1', chatId }, layout: { ...WITH_TERMINAL.layout, grid }, layoutRevision, layoutCause: 'switch' });

    await wrapper!.setProps({ state: switchTo('c2', { ...WITH_TERMINAL.layout.grid, bottomHeight: 300 }, 1) });
    await flushPromises();
    expect(flushed).toEqual([{ transition: 'none', rows: expect.stringContaining('300px') }]);
    // once the new sizes are the computed style, the transition is back for the next change
    expect(style().transition).toContain('grid-template-rows');

    // a chat with its editor maximized: the pane takes the grid at once, with no glide
    await wrapper!.setProps({ state: switchTo('c3', { ...WITH_TERMINAL.layout.grid, maximized: 'editor' }, 2) });
    await flushPromises();
    expect(flushed).toHaveLength(2);
    expect(flushed[1]!.transition).toBe('none');
    expect(animate).not.toHaveBeenCalled();

    await wrapper!.setProps({ state: { ...WITH_TERMINAL, selected: { projectKey: 'p1', chatId: 'c3' }, layoutRevision: 3, layoutCause: 'replace' } });
    await flushPromises();
    expect(flushed).toHaveLength(2);
    expect(style().gridTemplateRows).toContain('230px');
    expect(style().transition).toContain('grid-template-rows');
    expect(animate).toHaveBeenCalledOnce();
  });
});

// Each slot's rectangle at the default layout, so a pane that changes slot has somewhere to glide from.
const SLOT_RECTS: Record<string, { left: number; top: number; width: number; height: number }> = {
  main: { left: 0, top: 0, width: 600, height: 500 },
  side: { left: 605, top: 0, width: 395, height: 500 },
  bottom: { left: 0, top: 505, width: 1000, height: 230 },
};

function stubSlotRects(): void {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const rect = SLOT_RECTS[this.dataset.slot ?? ''] ?? { left: 0, top: 0, width: 0, height: 0 };
    return { ...rect, x: rect.left, y: rect.top, right: rect.left + rect.width, bottom: rect.top + rect.height, toJSON: () => rect } as DOMRect;
  });
}

function countSettled(): { count: () => number } {
  let count = 0;
  const listener = (): void => { count++; };
  beforeEach(() => window.addEventListener(LAYOUT_SETTLED_EVENT, listener));
  afterEach(() => window.removeEventListener(LAYOUT_SETTLED_EVENT, listener));
  return { count: () => count };
}

const SWAPPED: ShellGridLayout = { ...WITH_TERMINAL.layout.grid, slots: { main: 'chat', side: 'terminal', bottom: 'editor' } };
const swapped = (): ShellState => ({ ...WITH_TERMINAL, layout: { ...WITH_TERMINAL.layout, grid: SWAPPED } });

describe('layout grid pane moves', () => {
  const settled = countSettled();

  it('announces the layout settled once every pane that changed slot has finished gliding', async () => {
    stubSlotRects();
    const finishes: Array<() => void> = [];
    const animate = vi.fn(() => ({ finished: new Promise<void>((resolve) => finishes.push(resolve)) }) as unknown as Animation);
    Object.defineProperty(HTMLElement.prototype, 'animate', { value: animate, configurable: true, writable: true });
    mountGrid();
    const before = settled.count();

    await wrapper!.setProps({ state: swapped() });
    await flushPromises();
    expect(animate).toHaveBeenCalledTimes(2);
    expect(settled.count()).toBe(before);
    finishes[0]!();
    await flushPromises();
    expect(settled.count()).toBe(before);
    finishes[1]!();
    await flushPromises();
    expect(settled.count()).toBe(before + 1);
  });

  it('announces it right after the move when motion is reduced', async () => {
    document.documentElement.setAttribute('data-reduced-motion', '');
    stubSlotRects();
    const animate = vi.fn();
    Object.defineProperty(HTMLElement.prototype, 'animate', { value: animate, configurable: true, writable: true });
    mountGrid();
    const before = settled.count();
    await wrapper!.setProps({ state: swapped() });
    await flushPromises();
    expect(animate).not.toHaveBeenCalled();
    expect(settled.count()).toBe(before + 1);
  });
});

describe('layout grid pane drag', () => {
  function mountDraggable(requestOverlay: (request: unknown) => Promise<OverlayAnswer>) {
    vi.spyOn(HTMLElement.prototype, 'setPointerCapture').mockImplementation(() => {});
    const api = fakeShellApi([], { requestOverlay: vi.fn(requestOverlay) });
    wrapper = mount(LayoutGrid, {
      props: { api, state: WITH_TERMINAL, focusOverlay: false, sidebarSliding: false },
      global: { plugins: [shellI18n], stubs: { transition: true, TerminalPane: true } },
      attachTo: document.body,
    });
    const grip = wrapper.get('[data-testid="pane-grip-chat"]');
    const drag = async (pointerId: number): Promise<void> => {
      await grip.trigger('pointerdown', { button: 0, pointerId, clientX: 10, clientY: 10 });
      await grip.trigger('pointermove', { pointerId, clientX: 40, clientY: 40 });
    };
    return { api, grip, drag };
  }

  it('ends a drag whose drop zones request fails, so the next drag starts', async () => {
    const { api, grip, drag } = mountDraggable(vi.fn()
      .mockRejectedValueOnce(new Error('No handler registered'))
      .mockResolvedValue({ kind: 'dropZones', slot: null }));
    await drag(1);
    await grip.trigger('pointerup', { pointerId: 1 });
    await flushPromises();
    expect(grip.classes().filter((name) => name.includes('bg-(--d-'))).toEqual(['hover:bg-(--d-hover)']);
    await drag(1);
    expect(api.requestOverlay).toHaveBeenCalledTimes(2);
  });

  it('stops following a pointer whose capture was lost, and a new press drops the last press\'s listeners', async () => {
    const { api, grip, drag } = mountDraggable(async () => ({ kind: 'dropZones', slot: null }));
    await grip.trigger('pointerdown', { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    await grip.trigger('lostpointercapture', { pointerId: 1 });
    await grip.trigger('pointermove', { pointerId: 1, clientX: 40, clientY: 40 });
    expect(api.requestOverlay).not.toHaveBeenCalled();

    await grip.trigger('pointerdown', { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    await grip.trigger('pointerdown', { button: 0, pointerId: 2, clientX: 10, clientY: 10 });
    await grip.trigger('pointermove', { pointerId: 1, clientX: 40, clientY: 40 });
    expect(api.requestOverlay).not.toHaveBeenCalled();
    await drag(3);
    expect(api.requestOverlay).toHaveBeenCalledOnce();
  });

  it('gives a grip one background class per state, so the pointer over a dragged grip never takes its tint', async () => {
    const { grip, drag } = mountDraggable(() => new Promise(() => undefined));
    const grounds = (): string[] => grip.classes().filter((name) => name.includes('bg-(--d-'));
    expect(grounds()).toEqual(['hover:bg-(--d-hover)']);
    await drag(1);
    expect(grounds()).toEqual(['bg-(--d-accent-soft)']);
  });
});

describe('the grid context', () => {
  it('reports gliding while a grid-template transition runs on the grid or the sidebar beside it slides', async () => {
    let context: GridContext | undefined;
    const Probe = defineComponent({ setup: () => { context = inject(GRID_CONTEXT); return () => null; } });
    wrapper = mount(LayoutGrid, {
      props: { api: fakeShellApi(), state: WITH_TERMINAL, focusOverlay: false, sidebarSliding: false },
      slots: { chat: Probe },
      global: { plugins: [shellI18n], stubs: { transition: true, TerminalPane: true, PaneGrip: true } },
    });
    const grid = wrapper.get('[data-testid="layout-grid"]');
    const transition = (type: string, propertyName: string) => grid.element.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { propertyName }));
    expect(context!.gliding.value).toBe(false);

    transition('transitionrun', 'grid-template-rows');
    transition('transitionrun', 'grid-template-columns');
    transition('transitionend', 'grid-template-rows');
    expect(context!.gliding.value).toBe(true);
    transition('transitioncancel', 'grid-template-columns');
    expect(context!.gliding.value).toBe(false);
    // a transition a pane's content runs bubbles to the grid
    wrapper.get('[data-testid="chat-slot"]').element.dispatchEvent(Object.assign(new Event('transitionrun', { bubbles: true }), { propertyName: 'grid-template-rows' }));
    expect(context!.gliding.value).toBe(false);

    await wrapper.setProps({ sidebarSliding: true });
    expect(context!.gliding.value).toBe(true);
  });
});

describe('a pane drag whose pointer capture ends', () => {
  // Chromium ends the grip's capture when main shows the overlay above the shell; the window still gets the pressed pointer.
  it('follows the pointer and its release through the window once the drag began', async () => {
    vi.spyOn(HTMLElement.prototype, 'setPointerCapture').mockImplementation(() => {});
    const api = fakeShellApi([], { requestOverlay: vi.fn(async () => ({ kind: 'dropZones' as const, slot: null })) });
    wrapper = mount(LayoutGrid, {
      props: { api, state: WITH_TERMINAL, focusOverlay: false, sidebarSliding: false },
      global: { plugins: [shellI18n], stubs: { transition: true, TerminalPane: true } },
      attachTo: document.body,
    });
    const grip = wrapper.get('[data-testid="pane-grip-chat"]');
    await grip.trigger('pointerdown', { button: 0, pointerId: 1, clientX: 10, clientY: 10 });
    await grip.trigger('pointermove', { pointerId: 1, clientX: 40, clientY: 40 });
    expect(api.requestOverlay).toHaveBeenCalledOnce();
    await grip.trigger('lostpointercapture', { pointerId: 1 });
    const chatSlot = wrapper.get('[data-testid="chat-slot"]').element;
    chatSlot.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 300, clientY: 200, bubbles: true }));
    expect(api.reportDropZonesPointer).toHaveBeenLastCalledWith({ x: 300, y: 200, released: false });
    chatSlot.dispatchEvent(new PointerEvent('pointerup', { pointerId: 1, clientX: 310, clientY: 210, bubbles: true }));
    expect(api.reportDropZonesPointer).toHaveBeenLastCalledWith({ x: 310, y: 210, released: true });
    chatSlot.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, clientX: 320, clientY: 220, bubbles: true }));
    expect(api.reportDropZonesPointer).toHaveBeenCalledTimes(2);
  });
});

// A banner always sits under a header: the chat row has no slot above it, and the slot's content spans its full width.
describe('the chat pane', () => {
  it('takes content only in the gutter under its grip cell and in the slot, never above the chat row', () => {
    wrapper = mount(LayoutGrid, {
      props: { api: fakeShellApi(), state: STATE, focusOverlay: false, sidebarSliding: false },
      slots: { chatBanner: '<div data-testid="above-row" />', chatGutter: '<div data-testid="gutter-strip" />', chat: '<div data-testid="slot-content" />' },
      global: { plugins: [shellI18n], stubs: { transition: true, TerminalPane: true, PaneGrip: true } },
    });
    expect(wrapper.find('[data-testid="above-row"]').exists()).toBe(false);
    const strip = wrapper.get('[data-testid="gutter-strip"]').element;
    expect(strip.previousElementSibling?.className).toContain('h-11.5');
    const slot = wrapper.get('[data-testid="chat-slot"]');
    expect(slot.find('[data-testid="slot-content"]').exists()).toBe(true);
    expect(slot.classes()).not.toContain('items-center');
  });
});

describe('a sash sizing the pane before it', () => {
  function mountSash(pane?: 'before') {
    wrapper = mount(Sash, { props: { orientation: 'horizontal', label: 'Resize', value: 150, min: 60, max: 400, ...(pane ? { pane } : {}) }, global: { plugins: [shellI18n] } });
    vi.spyOn(HTMLElement.prototype, 'setPointerCapture').mockImplementation(() => {});
    return wrapper;
  }

  it('grows the section above as the sash moves down, by pointer and by key, and reports that size', async () => {
    const sash = mountSash('before');
    expect(sash.attributes('aria-valuenow')).toBe('150');
    await sash.trigger('pointerdown', { button: 0, pointerId: 1, clientY: 200 });
    await sash.trigger('pointermove', { pointerId: 1, clientY: 250 });
    expect(sash.emitted('resize')!.at(-1)).toEqual([200]);
    await sash.trigger('pointerup', { pointerId: 1, clientY: 250 });
    await sash.trigger('keydown', { key: 'ArrowDown' });
    await sash.trigger('keydown', { key: 'ArrowUp' });
    const [down, up] = sash.emitted('resize')!.slice(-2).map(([size]) => size as number);
    expect(down).toBeGreaterThan(150);
    expect(up).toBeLessThan(150);
  });

  it('shrinks the slot below as the sash moves down by default, and leaves its stacking to the caller', async () => {
    const sash = mountSash();
    await sash.trigger('pointerdown', { button: 0, pointerId: 1, clientY: 200 });
    await sash.trigger('pointermove', { pointerId: 1, clientY: 250 });
    expect(sash.emitted('resize')!.at(-1)).toEqual([100]);
    expect(sash.classes()).not.toContain('z-2');
  });

  it('ends a drag at the release point even when the last move before it never arrived, then commits', async () => {
    const sash = mountSash('before');
    await sash.trigger('pointerdown', { button: 0, pointerId: 1, clientY: 200 });
    await sash.trigger('pointermove', { pointerId: 1, clientY: 233 });
    await sash.trigger('pointerup', { pointerId: 1, clientY: 240 });
    expect(sash.emitted('resize')!.at(-1)).toEqual([190]);
    expect(sash.emitted('commit')).toHaveLength(1);
  });

  it('commits a cancelled drag at the last moved size, since a cancel has no release point', async () => {
    const sash = mountSash('before');
    await sash.trigger('pointerdown', { button: 0, pointerId: 1, clientY: 200 });
    await sash.trigger('pointermove', { pointerId: 1, clientY: 233 });
    await sash.trigger('pointercancel', { pointerId: 1, clientY: 0 });
    expect(sash.emitted('resize')).toEqual([[183]]);
    expect(sash.emitted('commit')).toHaveLength(1);
  });

  // rem-derived bounds are fractional in a compact theme; End must read as the maximum (WAI-ARIA window splitter)
  it('reports its value and bounds in whole pixels, so Home and End reach exactly the minimum and maximum', async () => {
    wrapper = mount(Sash, { props: { orientation: 'horizontal', label: 'Resize', value: 300.4, min: 60.4, max: 614.15625 }, global: { plugins: [shellI18n] } });
    const sash = wrapper;
    expect([sash.attributes('aria-valuemin'), sash.attributes('aria-valuenow'), sash.attributes('aria-valuemax')]).toEqual(['61', '300', '614']);
    await sash.trigger('keydown', { key: 'End' });
    await sash.trigger('keydown', { key: 'Home' });
    expect(sash.emitted('resize')).toEqual([[614], [61]]);
    await sash.setProps({ value: 614 });
    expect(sash.attributes('aria-valuenow')).toBe(sash.attributes('aria-valuemax'));
  });
});

describe('layout grid Starred tabs', () => {
  // main lays the chat view on the chat slot, so the strip above it keeps one height while shown
  it('puts every project\'s stars above the chat slot at one height, and none for no stars', () => {
    const remote: ShellProject = { ...STATE.projects[0]!, key: 'ssh+h1|/srv/app', name: 'app', fsPath: '/srv/app', authority: { kind: 'ssh', key: 'ssh+h1', hostId: 'h1', name: 'prod-1' }, platform: 'linux', trash: false };
    mountGrid({
      ...WITH_TERMINAL,
      projects: [...STATE.projects, remote],
      starred: [{ id: 'c1', projectKey: 'p1', title: 'Fix login' }, { id: 'c9', projectKey: 'p2', title: 'Ship it' }, { id: 'r1', projectKey: remote.key, title: 'Deploy' }],
    });
    const pane = wrapper!.get('[data-testid="grid-pane-chat"]').element;
    const strip = pane.querySelector('[data-testid="starred-tabs"]')!;
    expect([...strip.classList]).toEqual(expect.arrayContaining(['h-9', 'shrink-0']));
    expect(strip.compareDocumentPosition(pane.querySelector('[data-testid="chat-slot"]')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect([...strip.querySelectorAll('[data-testid="starred-tab"]')].map((tab) => tab.getAttribute('title'))).toEqual(['Fix login', 'Ship it\nbeta', 'Deploy\napp on prod-1']);
    wrapper!.unmount();
    mountGrid({ ...WITH_TERMINAL, starred: [] });
    expect(wrapper!.find('[data-testid="starred-tabs"]').exists()).toBe(false);
  });
});

describe('the editor pane element', () => {
  // Monaco reads its theme on this element, never on the first editor marker a document query finds.
  it('hands its editor pane to the editor theme, and takes it back when it unmounts', () => {
    mountGrid();
    expect(editorPaneElement()).toBe(wrapper!.get('[data-testid="grid-pane-editor"]').element);
    wrapper!.unmount();
    wrapper = undefined;
    expect(editorPaneElement()).toBeNull();
  });
});
