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

function mountFeedback(setup: { readonly count?: number; readonly rtl?: boolean; readonly move?: ReorderFeedbackOptions['move']; readonly slide?: boolean; readonly spacing?: readonly number[] } = {}) {
  const rtl = setup.rtl === true;
  const order = shallowRef<readonly string[]>(Array.from({ length: setup.count ?? 10 }, (_, index) => `i${index}`));
  const move = vi.fn(setup.move ?? (async () => true));
  let position = 0;
  const end = (): number => Math.max(0, order.value.length * SIZE - VIEW);
  // px of space after each item in a left-to-right row; none by default
  const spaceBefore = (index: number): number => (setup.spacing ?? []).slice(0, index).reduce((sum, space) => sum + space, 0);
  // where layout holds an item in the content row now, so a published move changes it and no transform does
  const layoutOf = (element: HTMLElement): number => {
    const index = element.parentElement ? [...element.parentElement.children].indexOf(element) : 0;
    return rtl ? (order.value.length - 1 - index) * SIZE : index * SIZE + spaceBefore(index);
  };
  // the content row's left edge in client px, which the scroll moves; a right-to-left row overflows to the left
  const contentLeft = (): number => (rtl ? VIEW - order.value.length * SIZE : 0) - position;
  // client px an item is drawn moved by: its transform, or where a transition holds it on the way to that
  const drawn = new Map<string, number>();
  const moveOf = (element: HTMLElement): number => drawn.get(element.dataset.id ?? '') ?? Number(/translateX\((-?[\d.]+)px\)/.exec(element.style.transform)?.[1] ?? 0);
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
      return () => h('div', { ref: scroller, dir: rtl ? 'rtl' : undefined }, h('div', order.value.map((id) => h('div', { key: id, 'data-id': id, style: { transform: api.shiftOf(id) ? `translateX(${api.shiftOf(id)}px)` : '' } }))));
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
    if (this === element) return new DOMRect(0, 0, VIEW, VIEW);
    return new DOMRect(contentLeft() + layoutOf(this) + moveOf(this), 0, SIZE, VIEW);
  });
  // Chromium's computed transform of an item, its drawn move as a matrix; happy-dom gives the inline value as written
  const computed = window.getComputedStyle.bind(window);
  vi.spyOn(window, 'getComputedStyle').mockImplementation((target: Element, pseudo?: string | null) => {
    const style = computed(target, pseudo);
    if (!(target instanceof HTMLElement) || target.dataset.id === undefined) return style;
    const transform = moveOf(target) ? `matrix(1, 0, 0, 1, ${moveOf(target)}, 0)` : 'none';
    return new Proxy(style, { get: (base, key) => (key === 'transform' ? transform : Reflect.get(base, key)) });
  });
  vi.spyOn(HTMLElement.prototype, 'offsetLeft', 'get').mockImplementation(function (this: HTMLElement) {
    return layoutOf(this);
  });
  vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockReturnValue(0);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(VIEW);
  const reflows = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(SIZE);
  return { wrapper, api, element, order, move, reflows, drawn, position: () => position, scrollTo: (to: number) => (element.scrollLeft = to) };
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
  document.documentElement.removeAttribute('data-reduced-motion');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a native drag over the items', () => {
  const shifts = (api: ReturnType<typeof useReorderFeedback>, count = 10): number[] => Array.from({ length: count }, (_, index) => api.shiftOf(`i${index}`));

  it('lifts the dragged item a frame after the drag reaches the items, and slides the items between its place and its slot aside by its size', async () => {
    const { api } = mountFeedback({ count: 5 });
    await nextTick();
    // past i2's middle: i1 lands after it
    expect(api.over('i1', { x: 260, y: 10 })).toBe(true);
    // the drag image is taken from the item as it stands, so nothing moves until the next frame
    expect(api.collapsedId.value).toBeNull();
    expect(shifts(api, 5)).toEqual([0, 0, 0, 0, 0]);
    frame();
    expect(api.collapsedId.value).toBe('i1');
    // i1 sits in the gap, which i2 left
    expect(shifts(api, 5)).toEqual([0, 100, -100, 0, 0]);
    expect(api.sliding.value).toBe(true);
  });

  it('opens the gap at the dragged item\'s own place where a drop there moves nothing', async () => {
    const { api } = mountFeedback({ count: 3 });
    await nextTick();
    expect(api.over('i1', { x: 140, y: 10 })).toBe(false);
    frame();
    expect(api.collapsedId.value).toBe('i1');
    expect(shifts(api, 3)).toEqual([0, 0, 0]);
  });

  it('picks the slot from where layout holds the items, so their slide never moves it', async () => {
    const { api, drawn } = mountFeedback({ count: 5 });
    await nextTick();
    api.over('i1', { x: 260, y: 10 });
    frame();
    await nextTick();
    // the items as their slide draws them
    drawn.set('i2', -300);
    expect(api.over('i1', { x: 260, y: 10 })).toBe(true);
    expect(shifts(api, 5)).toEqual([0, 100, -100, 0, 0]);
  });

  it('picks the slot from the layout when the drag comes back while the items still slide home', async () => {
    const { api, drawn } = mountFeedback({ count: 5 });
    await nextTick();
    api.over('i1', { x: 260, y: 10 });
    frame();
    await nextTick();
    api.leave();
    await nextTick();
    // a fifth of the way home: i1 from its gap, i2 from its place aside
    drawn.set('i1', 80);
    drawn.set('i2', -80);
    // i2's first half is still ahead: a drop here leaves i1 where it is
    expect(api.over('i1', { x: 240, y: 10 })).toBe(false);
    frame();
    expect(shifts(api, 5)).toEqual([0, 0, 0, 0, 0]);
  });

  it('picks the slot from the layout for a drag that starts while a dropped item still stands in its gap', async () => {
    const { api } = mountFeedback({ count: 5, move: () => new Promise<boolean>(() => {}) });
    await nextTick();
    api.over('i0', { x: 360, y: 10 });
    frame();
    expect(api.drop('i0', { x: 360, y: 10 })).toBe(true);
    await nextTick();
    expect(shifts(api, 5)).toEqual([300, -100, -100, -100, 0]);
    // the gap closes as the next drag measures, before the DOM drops its transforms
    expect(api.over('i4', { x: 260, y: 10 })).toBe(true);
    frame();
    expect(shifts(api, 5)).toEqual([0, 0, 0, 100, -100]);
  });

  it('picks the slot from the layout after the order changes under the drag', async () => {
    const { api, order } = mountFeedback({ count: 5 });
    await nextTick();
    api.over('i1', { x: 360, y: 10 });
    frame();
    await nextTick();
    expect(shifts(api, 5)).toEqual([0, 200, -100, -100, 0]);
    // main opens a tab before them while the gap is drawn
    order.value = ['n', ...order.value];
    await nextTick();
    expect(api.over('i1', { x: 360, y: 10 })).toBe(true);
    frame();
    expect(shifts(api, 5)).toEqual([0, 100, -100, 0, 0]);
  });

  it('opens a gap of the item\'s size and the least space between neighbours', async () => {
    const { api } = mountFeedback({ count: 3, spacing: [6, 2] });
    await nextTick();
    // i0 spans 0 to 100, i1 106 to 206, i2 208 to 308
    expect(api.over('i0', { x: 290, y: 10 })).toBe(true);
    frame();
    expect(shifts(api, 3)).toEqual([208, -102, -102]);
  });

  it('closes the gap and puts the item back when leave() runs, as a drag that leaves or ends without a drop calls it', async () => {
    const { api, move } = mountFeedback({ count: 5 });
    await nextTick();
    api.over('i1', { x: 260, y: 10 });
    frame();
    api.leave();
    expect(api.collapsedId.value).toBeNull();
    expect(shifts(api, 5)).toEqual([0, 0, 0, 0, 0]);
    // the items slide home, so the slide stays until they are there
    expect(api.sliding.value).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(api.sliding.value).toBe(false);
    expect(move).not.toHaveBeenCalled();
  });

  it('keeps a dropped item in its gap until the owner publishes the order, which takes the gap away with no slide', async () => {
    let answer!: (saved: boolean) => void;
    const { api, order, move } = mountFeedback({ count: 3, move: () => new Promise<boolean>((resolve) => (answer = resolve)) });
    await nextTick();
    api.over('i0', { x: 260, y: 10 });
    frame();
    expect(api.drop('i0', { x: 260, y: 10 })).toBe(true);
    expect(move).toHaveBeenCalledWith('i0', 2);
    // the drag's end comes before main answers
    api.leave();
    expect(api.collapsedId.value).toBe('i0');
    expect(shifts(api, 3)).toEqual([200, -100, -100]);
    order.value = ['i1', 'i2', 'i0'];
    await nextTick();
    expect(api.collapsedId.value).toBeNull();
    expect(shifts(api, 3)).toEqual([0, 0, 0]);
    expect(api.sliding.value).toBe(false);
    answer(true);
    await flushPromises();
    expect(api.collapsedId.value).toBeNull();
  });

  it('slides a dropped item\'s neighbours back when the owner refuses the move', async () => {
    const { api } = mountFeedback({ count: 3, move: async () => false });
    await nextTick();
    api.over('i0', { x: 260, y: 10 });
    frame();
    api.drop('i0', { x: 260, y: 10 });
    await flushPromises();
    expect(api.collapsedId.value).toBeNull();
    expect(shifts(api, 3)).toEqual([0, 0, 0]);
    expect(api.sliding.value).toBe(true);
  });

  it('moves the items without the slide under reduced motion', async () => {
    document.documentElement.setAttribute('data-reduced-motion', '');
    try {
      const { api } = mountFeedback({ count: 5 });
      await nextTick();
      api.over('i1', { x: 260, y: 10 });
      frame();
      expect(shifts(api, 5)).toEqual([0, 100, -100, 0, 0]);
      expect(api.sliding.value).toBe(false);
    } finally {
      document.documentElement.removeAttribute('data-reduced-motion');
    }
  });

  it('scrolls the scroller near its edge, moving the slot as the items scroll, until it leaves', async () => {
    const { api, position, scrollTo } = mountFeedback();
    // the scroll listener attaches once the mounted scroller reaches its ref
    await nextTick();
    expect(api.over('i1', { x: VIEW - 1, y: 10 })).toBe(true);
    frame();
    // i1 lands after i2
    expect(shifts(api).slice(0, 4)).toEqual([0, 100, -100, 0]);
    const zone = remPx(DRAG_AUTO_SCROLL.edgeRem);
    expect(position()).toBe(Math.ceil(remPx(DRAG_AUTO_SCROLL.maxStepRem) * (zone - 1) / zone));
    scrollTo(SIZE);
    // and after i3 once the strip scrolled an item on
    expect(shifts(api).slice(0, 5)).toEqual([0, 200, -100, -100, 0]);
    api.leave();
    expect(frames.size).toBe(0);
    expect(shifts(api)).toEqual(Array(10).fill(0));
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

  it('counts the slots of a right-to-left strip from its right edge, and slides its items toward its left', async () => {
    const { api, move } = mountFeedback({ count: 3, rtl: true });
    await nextTick();
    // i0 spans 200 to 300, i1 100 to 200, i2 0 to 100
    expect(api.over('i0', { x: 90, y: 10 })).toBe(true);
    frame();
    expect(shifts(api, 3)).toEqual([-100, 100, 0]);
    expect(api.drop('i0', { x: 90, y: 10 })).toBe(true);
    expect(move).toHaveBeenCalledWith('i0', 1);
    expect(api.over('i0', { x: 260, y: 10 })).toBe(false);
  });
});

describe('an item dragged in from outside the list', () => {
  const shifts = (api: ReturnType<typeof useReorderFeedback>, count: number): number[] => Array.from({ length: count }, (_, index) => api.shiftOf(`i${index}`));

  it('opens a gap as wide as the middle-sized item at the slot it would go in, moving it as the items scroll, until it leaves', async () => {
    const { api, scrollTo } = mountFeedback({ count: 5 });
    await nextTick();
    // past i1's middle: after it
    api.overInsert({ x: 160, y: 10 });
    expect(shifts(api, 5)).toEqual([0, 0, 100, 100, 100]);
    expect(api.collapsedId.value).toBeNull();
    scrollTo(SIZE);
    expect(shifts(api, 5)).toEqual([0, 0, 0, 100, 100]);
    api.leave();
    expect(shifts(api, 5)).toEqual([0, 0, 0, 0, 0]);
    expect(frames.size).toBe(0);
  });

  it('counts the slots of a right-to-left strip from its right edge', async () => {
    const { api } = mountFeedback({ count: 3, rtl: true });
    await nextTick();
    // i0 spans 200 to 300, i1 100 to 200, i2 0 to 100
    api.overInsert({ x: 290, y: 10 });
    expect(shifts(api, 3)).toEqual([-100, -100, -100]);
    const put = vi.fn(async () => false);
    api.dropInsert('new', { x: 290, y: 10 }, put);
    api.dropInsert('new', { x: 10, y: 10 }, put);
    expect(put.mock.calls).toEqual([[0], [3]]);
  });

  it('asks for no index while an item of the order is not rendered yet, and opens no gap', async () => {
    const { api, order } = mountFeedback({ count: 3 });
    await nextTick();
    order.value = [...order.value, 'i3'];
    const put = vi.fn(async () => true);
    api.dropInsert('new', { x: 10, y: 10 }, put);
    expect(put).toHaveBeenCalledWith(null);
    expect(shifts(api, 4)).toEqual([0, 0, 0, 0]);
  });

  it('holds the gap of a dropped item until the owner publishes it, and announces it where it went', async () => {
    let answer!: (saved: boolean) => void;
    const { api, order } = mountFeedback({ count: 3 });
    await nextTick();
    api.overInsert({ x: 160, y: 10 });
    const put = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
    api.dropInsert('new', { x: 160, y: 10 }, put);
    expect(put).toHaveBeenCalledWith(2);
    // the drag's end comes before the owner answers
    api.leave();
    answer(true);
    await flushPromises();
    expect(shifts(api, 3)).toEqual([0, 0, 100]);
    order.value = ['i0', 'i1', 'new', 'i2'];
    await nextTick();
    expect(shifts(api, 3)).toEqual([0, 0, 0]);
    expect(api.sliding.value).toBe(false);
    await flushPromises();
    expect(api.announcement.value).toBe('new moved to position 3 of 4');
  });

  it('closes the gap of a dropped item the owner refuses', async () => {
    const { api } = mountFeedback({ count: 3 });
    await nextTick();
    api.overInsert({ x: 160, y: 10 });
    api.dropInsert('new', { x: 160, y: 10 }, async () => false);
    expect(shifts(api, 3)).toEqual([0, 0, 100]);
    await flushPromises();
    expect(shifts(api, 3)).toEqual([0, 0, 0]);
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
