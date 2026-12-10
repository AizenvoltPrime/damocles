// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref, shallowRef } from 'vue';
import { remPx } from '@/composables/useRemPx';
import { DRAG_AUTO_SCROLL } from '@/composables/useDragAutoScroll';
import { useReorderFeedback, type ReorderFeedbackOptions } from '../useReorderFeedback';

// Items of 100px along x in a 300px scroller at client px 0; a right-to-left strip lays them out from its right edge.
const SIZE = 100;
const VIEW = 300;

let frames: Map<number, FrameRequestCallback>;
let nextFrame = 0;
const mounted: VueWrapper[] = [];

function frame(): void {
  const due = [...frames];
  frames.clear();
  for (const [, callback] of due) callback(0);
}

function mountFeedback(setup: { readonly count?: number; readonly rtl?: boolean; readonly move?: ReorderFeedbackOptions['move']; readonly slide?: boolean } = {}) {
  const rtl = setup.rtl === true;
  const order = shallowRef<readonly string[]>(Array.from({ length: setup.count ?? 10 }, (_, index) => `i${index}`));
  const move = vi.fn(setup.move ?? (async () => true));
  let position = 0;
  const end = (): number => Math.max(0, order.value.length * SIZE - VIEW);
  // where the DOM holds an item now, so a published move changes its rect
  const startOf = (element: HTMLElement): number => {
    const index = element.parentElement ? [...element.parentElement.children].indexOf(element) : 0;
    return rtl ? VIEW - (index + 1) * SIZE : index * SIZE;
  };
  let api!: ReturnType<typeof useReorderFeedback>;
  const List = defineComponent({
    setup() {
      const scroller = ref<HTMLElement | null>(null);
      api = useReorderFeedback({
        scroller,
        axis: 'x',
        order: () => order.value,
        element: (id) => scroller.value?.querySelector<HTMLElement>(`[data-id="${id}"]`) ?? null,
        nameOf: (id) => id,
        move,
        announce: (name, position, count) => `${name} moved to position ${position} of ${count}`,
        ...(setup.slide === false ? { slide: false } : {}),
      });
      return () => h('div', { ref: scroller, dir: rtl ? 'rtl' : undefined }, h('div', order.value.map((id) => h('div', { key: id, 'data-id': id }))));
    },
  });
  const wrapper = mount(List, { attachTo: document.body });
  mounted.push(wrapper);
  const element = wrapper.element as HTMLElement;
  Object.defineProperty(element, 'scrollLeft', {
    configurable: true,
    get: () => position,
    set: (value: number) => {
      position = rtl ? Math.min(0, Math.max(-end(), value)) : Math.max(0, Math.min(end(), value));
      element.dispatchEvent(new Event('scroll'));
    },
  });
  Object.defineProperty(element, 'scrollWidth', { configurable: true, get: () => Math.max(VIEW, order.value.length * SIZE) });
  Object.defineProperty(element, 'clientWidth', { configurable: true, value: VIEW });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this === element ? new DOMRect(0, 0, VIEW, VIEW) : new DOMRect(startOf(this) - position, 0, SIZE, VIEW);
  });
  vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) {
    return startOf(this);
  });
  vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockReturnValue(0);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(VIEW);
  const reflows = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(SIZE);
  return { wrapper, api, element, order, move, reflows, position: () => position, scrollTo: (to: number) => (element.scrollLeft = to) };
}

beforeAll(() => {
  // the user agent's rule; happy-dom computes no direction from the attribute itself
  const sheet = document.createElement('style');
  sheet.textContent = '[dir="rtl"] { direction: rtl; }';
  document.head.append(sheet);
});

beforeEach(() => {
  frames = new Map();
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    frames.set(++nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a native drag over the items', () => {
  it('scrolls the scroller near its edge, moving the line as the items scroll, until it leaves', async () => {
    const { api, position, scrollTo } = mountFeedback();
    // the scroll listener attaches once the mounted scroller reaches its ref
    await nextTick();
    expect(api.over('i1', { x: VIEW - 1, y: 10 })).toBe(true);
    expect(api.line.value).toBe(3 * SIZE);
    frame();
    const zone = remPx(DRAG_AUTO_SCROLL.edgeRem);
    expect(position()).toBe(Math.ceil(remPx(DRAG_AUTO_SCROLL.maxStepRem) * (zone - 1) / zone));
    scrollTo(SIZE);
    expect(api.line.value).toBe(4 * SIZE);
    api.leave();
    expect(frames.size).toBe(0);
    expect(api.line.value).toBeNull();
  });

  it('holds the scroller near its edges, so Chromium\'s own drag scroll does not add to it, until the drag leaves', async () => {
    const { api } = mountFeedback();
    await nextTick();
    api.over('i1', { x: VIEW / 2, y: 10 });
    expect(api.holding.value).toBe(false);
    api.over('i1', { x: VIEW - 1, y: 10 });
    expect(api.holding.value).toBe(true);
    api.leave();
    expect(api.holding.value).toBe(false);
  });

  it('counts the slots of a right-to-left strip from its right edge, and draws the line from its left', async () => {
    const { api, move } = mountFeedback({ count: 3, rtl: true });
    await nextTick();
    // i0 spans 200 to 300, i1 100 to 200, i2 0 to 100
    expect(api.over('i0', { x: 90, y: 10 })).toBe(true);
    expect(api.line.value).toBe(100);
    expect(api.drop('i0', { x: 90, y: 10 })).toBe(true);
    expect(move).toHaveBeenCalledWith('i0', 1);
    expect(api.over('i0', { x: 260, y: 10 })).toBe(false);
  });
});

describe('an item dragged in from outside the list', () => {
  it('draws the line at the slot it would go in, moving the line as the items scroll, until it leaves', async () => {
    const { api, scrollTo } = mountFeedback();
    await nextTick();
    // past i2's middle: after it
    api.overInsert({ x: VIEW - 1, y: 10 });
    expect(api.line.value).toBe(3 * SIZE);
    frame();
    scrollTo(SIZE);
    expect(api.line.value).toBe(4 * SIZE);
    api.leave();
    expect(api.line.value).toBeNull();
    expect(frames.size).toBe(0);
  });

  it('counts the slots of a right-to-left strip from its right edge, and takes the line away at the drop', async () => {
    const { api } = mountFeedback({ count: 3, rtl: true });
    await nextTick();
    // i0 spans 200 to 300, i1 100 to 200, i2 0 to 100
    api.overInsert({ x: 290, y: 10 });
    expect(api.line.value).toBe(VIEW);
    expect(api.dropInsert('new', { x: 290, y: 10 })).toBe(0);
    expect(api.line.value).toBeNull();
    expect(api.dropInsert('new', { x: 10, y: 10 })).toBe(3);
  });

  it('gives no index while an item of the order is not rendered yet', async () => {
    const { api, order } = mountFeedback({ count: 3 });
    await nextTick();
    order.value = [...order.value, 'i3'];
    expect(api.dropInsert('new', { x: 10, y: 10 })).toBeNull();
  });

  it('announces the dropped item where the owner published it', async () => {
    const { api, order } = mountFeedback({ count: 3 });
    await nextTick();
    expect(api.dropInsert('new', { x: 160, y: 10 })).toBe(2);
    order.value = ['i0', 'i1', 'new', 'i2'];
    await flushPromises();
    expect(api.announcement.value).toBe('new moved to position 3 of 4');
  });
});

describe('a move the owner publishes', () => {
  it('slides every moved item with one reflow', async () => {
    const { api, order, reflows } = mountFeedback({ count: 3 });
    await nextTick();
    void api.move('i0', 2);
    reflows.mockClear();
    order.value = ['i1', 'i2', 'i0'];
    await flushPromises();
    expect(reflows).toHaveBeenCalledTimes(1);
    for (const id of ['i0', 'i1', 'i2']) expect(document.querySelector(`[data-id="${id}"]`)!.classList.contains('t-row-move'), id).toBe(true);
  });

  it('names the item asked for in a swap of two neighbours', async () => {
    const { api, order } = mountFeedback({ count: 3 });
    await nextTick();
    void api.move('i1', 0);
    order.value = ['i1', 'i0', 'i2'];
    await flushPromises();
    expect(api.announcement.value).toBe('i1 moved to position 1 of 3');
  });

  it('forgets a move the owner refused, so a later move is announced by what moved', async () => {
    const { api, order } = mountFeedback({ count: 3, move: async () => false });
    await nextTick();
    await api.move('i1', 0);
    order.value = ['i1', 'i0', 'i2'];
    await flushPromises();
    expect(api.announcement.value).toBe('i0 moved to position 2 of 3');
  });

  it('forgets a move whose write failed, and logs the failure', async () => {
    const failure = new Error('write failed');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { api, order } = mountFeedback({ count: 3, move: () => Promise.reject(failure) });
    await nextTick();
    expect(await api.move('i1', 0)).toBe(false);
    expect(error).toHaveBeenCalledWith(expect.any(String), failure);
    order.value = ['i1', 'i0', 'i2'];
    await flushPromises();
    expect(api.announcement.value).toBe('i0 moved to position 2 of 3');
  });
});
