// @vitest-environment happy-dom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref, shallowRef } from 'vue';
import { remPx } from '@/composables/useRemPx';
import { DRAG_AUTO_SCROLL } from '@/composables/useDragAutoScroll';
import type { Axis } from '../reorder';
import { usePointerReorder, type PointerDrag, type PointerReorderOptions } from '../usePointerReorder';

// Items of 100px in a 300px container at client px 0 on both axes; a right-to-left row lays them out from its right edge.
const SIZE = 100;
const VIEW = 300;
const SETTLE = 'settle';
const ROOM = 'room-move';

let frames: Map<number, FrameRequestCallback>;
let nextFrame = 0;
const mounted: VueWrapper[] = [];

// One animation frame: runs the callbacks requested before it.
function frame(): void {
  const due = [...frames];
  frames.clear();
  for (const [, callback] of due) callback(0);
}

interface Setup {
  readonly axis?: Axis;
  readonly count?: number;
  readonly slot?: PointerReorderOptions['slot'];
  readonly rtl?: boolean;
  // the owner lists the items through `items`, not the rendered siblings
  readonly listed?: boolean;
  readonly drop?: (drag: PointerDrag) => Promise<boolean>;
  readonly onStart?: (drag: PointerDrag) => void;
  readonly land?: PointerReorderOptions['land'];
  // the zone of each item, by id: zone a spans the first 1000px along the axis and zone b the 300px after
  readonly zones?: Readonly<Record<string, string>>;
  // the properties the settle class transitions on an item whose transform it changes; a theme's rule can replace them
  readonly settleTransitions?: readonly string[];
}

// Chromium's CSSTransition as getAnimations lists it: running until it finishes or is cancelled, its finished promise
// rejecting on a cancel and marked handled.
class FakeTransition {
  playState: 'running' | 'finished' | 'idle' = 'running';
  readonly transitionProperty: string;
  readonly finished: Promise<FakeTransition>;
  private settle!: { resolve: (value: FakeTransition) => void; reject: (error: unknown) => void };
  constructor(transitionProperty: string) {
    this.transitionProperty = transitionProperty;
    this.finished = new Promise((resolve, reject) => (this.settle = { resolve, reject }));
    this.finished.catch(() => undefined);
  }

  finish(): void {
    this.playState = 'finished';
    this.settle.resolve(this);
  }

  cancel(): void {
    this.playState = 'idle';
    this.settle.reject(new DOMException('The transition was cancelled', 'AbortError'));
  }
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void; readonly reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function mountReorder(setup: Setup = {}) {
  const axis = setup.axis ?? 'x';
  const rtl = setup.rtl === true;
  const ids = ref(Array.from({ length: setup.count ?? 5 }, (_, index) => `i${index}`));
  const published = shallowRef<readonly string[]>(ids.value);
  const drop = vi.fn(setup.drop ?? (async () => true));
  const clicked = vi.fn();
  // the container's scroll position as the browser keeps it: 0 to the end in a left-to-right row, 0 to minus the end in a right-to-left one
  let position = 0;
  const end = (): number => Math.max(0, ids.value.length * SIZE - VIEW);
  const rectOf = (id: string): DOMRect => {
    const index = ids.value.indexOf(id);
    const start = rtl ? VIEW - (index + 1) * SIZE - position : index * SIZE - position;
    return axis === 'x' ? new DOMRect(start, 0, SIZE, VIEW) : new DOMRect(0, start, VIEW, SIZE);
  };
  let api!: ReturnType<typeof usePointerReorder>;
  const List = defineComponent({
    setup() {
      const container = ref<HTMLElement | null>(null);
      api = usePointerReorder({
        container,
        axis,
        slot: setup.slot ?? { kind: 'room', moveClass: ROOM },
        ...(setup.listed ? { items: () => ids.value.map((id) => ({ id, rect: rectOf(id) })) } : {}),
        pressed: (target) => {
          const id = target.closest<HTMLElement>('[data-drag-id]')?.dataset.dragId;
          const zone = id === undefined ? undefined : setup.zones?.[id];
          return id === undefined ? undefined : zone === undefined ? { id } : { id, zone };
        },
        drop,
        published: () => published.value,
        settleClass: SETTLE,
        ...(setup.onStart ? { onStart: setup.onStart } : {}),
        ...(setup.land ? { land: setup.land } : {}),
        ...(setup.zones ? { zones: () => ['a', 'b'].map((key) => ({ key, element: container.value!.querySelector<HTMLElement>(`[data-zone="${key}"]`)! })) } : {}),
      });
      return () => h('div', { ref: container, dir: rtl ? 'rtl' : undefined, onPointerdown: api.onPointerDown, onClickCapture: api.onClickCapture }, [
        h('div', ids.value.map((id) => h('div', { key: id, onClick: () => clicked(id), ...api.itemAttrs(id) }))),
        ...(setup.zones ? ['a', 'b'] : []).map((key) => h('div', { key, 'data-zone': key })),
      ]);
    },
  });
  // Vue drops an event of the millisecond its handler was attached in, which a press right after the mount can share
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() - 1);
  const wrapper = mount(List, { attachTo: document.body });
  clock.mockRestore();
  mounted.push(wrapper);
  const element = wrapper.element as HTMLElement;
  const scrollKey = axis === 'x' ? 'scrollLeft' : 'scrollTop';
  Object.defineProperty(element, scrollKey, {
    configurable: true,
    get: () => position,
    set: (value: number) => {
      position = rtl ? Math.min(0, Math.max(-end(), value)) : Math.max(0, Math.min(end(), value));
      element.dispatchEvent(new Event('scroll'));
    },
  });
  Object.defineProperty(element, axis === 'x' ? 'scrollWidth' : 'scrollHeight', { configurable: true, get: () => Math.max(VIEW, ids.value.length * SIZE) });
  Object.defineProperty(element, axis === 'x' ? 'clientWidth' : 'clientHeight', { configurable: true, value: VIEW });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.dataset.zone !== undefined) {
      const [start, size] = this.dataset.zone === 'a' ? [0, 1000] : [1000, VIEW];
      return axis === 'x' ? new DOMRect(start, 0, size, VIEW) : new DOMRect(0, start, VIEW, size);
    }
    return this === element ? new DOMRect(0, 0, VIEW, VIEW) : rectOf(this.dataset.dragId ?? '');
  });
  // the settle class's transitions start on an item as it takes the class, at the style update getAnimations makes
  const transitions = new Map<Element, FakeTransition[]>();
  vi.stubGlobal('CSSTransition', FakeTransition);
  vi.spyOn(Element.prototype, 'getAnimations').mockImplementation(function (this: Element) {
    if (!this.classList.contains(SETTLE)) transitions.delete(this);
    else if (!transitions.has(this)) transitions.set(this, (setup.settleTransitions ?? ['transform']).map((property) => new FakeTransition(property)));
    return (transitions.get(this) ?? []).filter((transition) => transition.playState === 'running') as unknown as Animation[];
  });

  const pointer = (type: string, at: number, buttons = type === 'pointerup' ? 0 : 1): PointerEvent =>
    new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, buttons, pointerId: 1, clientX: axis === 'x' ? at : 150, clientY: axis === 'y' ? at : 150 });
  const item = (id: string): HTMLElement => element.querySelector<HTMLElement>(`[data-drag-id="${id}"]`)!;
  const middle = (id: string): number => (axis === 'x' ? rectOf(id).left : rectOf(id).top) + SIZE / 2;
  return {
    wrapper,
    api,
    element,
    ids,
    published,
    drop,
    clicked,
    item,
    pointer,
    position: () => position,
    scrollTo: (to: number) => (element[scrollKey] = to),
    // presses `id` at its middle and moves 10px on, past the drag threshold
    grab(id: string): void {
      item(id).dispatchEvent(pointer('pointerdown', middle(id)));
      window.dispatchEvent(pointer('pointermove', middle(id) + 10));
    },
    move: (at: number, buttons?: number) => window.dispatchEvent(pointer('pointermove', at, buttons)),
    release: (at: number) => window.dispatchEvent(pointer('pointerup', at)),
    // the dragged item's slide back ends, or a theme switch cancels it
    settle(id: string): void {
      for (const transition of transitions.get(item(id)) ?? []) transition.finish();
    },
    cancelSettle(id: string): void {
      for (const transition of transitions.get(item(id)) ?? []) transition.cancel();
    },
    transforms: () => Object.fromEntries(ids.value.map((id) => [id, item(id).style.transform])),
  };
}

type Reorder = ReturnType<typeof mountReorder>;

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
  vi.spyOn(Element.prototype, 'setPointerCapture').mockImplementation(() => {});
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe.each(['x', 'y'] as const)('a drag along %s whose siblings make room', (axis) => {
  const translate = `translate${axis.toUpperCase()}`;

  it('moves the siblings between the item\'s place and its slot by its size, whichever way it goes, and lays them back when it slides back', async () => {
    const list = mountReorder({ axis });
    list.grab('i1');
    list.move(260);
    await nextTick();
    expect(list.api.drag.value?.target).toBe(2);
    expect(list.transforms()).toEqual({ i0: '', i1: `${translate}(110px) scale(1.02)`, i2: `${translate}(-100px)`, i3: '', i4: '' });
    for (const id of ['i0', 'i2', 'i3', 'i4']) expect(list.item(id).classList.contains(ROOM), id).toBe(true);

    list.move(40);
    await nextTick();
    expect(list.api.drag.value?.target).toBe(0);
    expect(list.transforms()).toEqual({ i0: `${translate}(100px)`, i1: `${translate}(-110px) scale(1.02)`, i2: '', i3: '', i4: '' });

    window.dispatchEvent(list.pointer('pointercancel', 40));
    await nextTick();
    expect(list.transforms()).toEqual({ i0: '', i1: '', i2: '', i3: '', i4: '' });
    expect(list.item('i1').classList.contains(SETTLE)).toBe(true);
    expect(list.item('i1').hasAttribute('data-dragging')).toBe(false);
  });

  it('takes the item to either end', async () => {
    const list = mountReorder({ axis, count: 3, drop: async () => false });
    list.grab('i0');
    list.move(290);
    await nextTick();
    expect(list.api.drag.value?.target).toBe(2);
    expect(list.transforms()).toEqual({ i0: `${translate}(240px) scale(1.02)`, i1: `${translate}(-100px)`, i2: `${translate}(-100px)` });
    list.release(290);
    await flushPromises();
    list.settle('i0');
    await nextTick();

    list.grab('i2');
    list.move(-40);
    await nextTick();
    expect(list.api.drag.value?.target).toBe(0);
    expect(list.transforms()).toEqual({ i0: `${translate}(100px)`, i1: `${translate}(100px)`, i2: `${translate}(-290px) scale(1.02)` });
  });

  it('lets a lone item follow the pointer and drop where it was, so the owner leaves it there', async () => {
    const list = mountReorder({ axis, count: 1, drop: async () => false });
    list.grab('i0');
    list.move(250);
    await nextTick();
    expect(list.api.drag.value).toMatchObject({ started: true, index: 0, target: 0 });
    expect(list.transforms()).toEqual({ i0: `${translate}(200px) scale(1.02)` });
    list.release(250);
    await flushPromises();
    expect(list.drop).toHaveBeenCalledWith(expect.objectContaining({ id: 'i0', index: 0, target: 0, siblings: ['i0'] }));
    expect(list.item('i0').classList.contains(SETTLE)).toBe(true);
  });
});

describe('a drag\'s start and its room', () => {
  it('tells the owner once, as the press moves past the threshold', async () => {
    const onStart = vi.fn();
    const list = mountReorder({ onStart });
    list.item('i1').dispatchEvent(list.pointer('pointerdown', 150));
    list.move(152);
    expect(onStart).not.toHaveBeenCalled();
    list.move(160);
    list.move(260);
    await nextTick();
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(onStart).toHaveBeenCalledWith(expect.objectContaining({ id: 'i1', started: true, index: 1 }));
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it('moves only the siblings between the item\'s place and its slot, and none in a list that marks the slot with a line', async () => {
    const list = mountReorder();
    list.grab('i3');
    list.move(130);
    await nextTick();
    expect(list.api.drag.value?.target).toBe(1);
    expect(list.transforms()).toEqual({ i0: '', i1: 'translateX(100px)', i2: 'translateX(100px)', i3: 'translateX(-220px) scale(1.02)', i4: '' });
    for (const id of ['i0', 'i4']) expect(list.item(id).style.transform, id).toBe('');

    const lined = mountReorder({ slot: { kind: 'line' } });
    lined.grab('i3');
    lined.move(130);
    await nextTick();
    expect(lined.api.drag.value?.target).toBe(1);
    for (const id of ['i0', 'i1', 'i2', 'i4']) expect([lined.item(id).style.transform, lined.item(id).classList.contains(ROOM)], id).toEqual(['', false]);
  });

  it('closes the room over another zone, where the owner refuses the drop', async () => {
    const list = mountReorder({ zones: { i0: 'a', i1: 'a', i2: 'a', i3: 'a', i4: 'a' } });
    list.grab('i1');
    list.move(260);
    await nextTick();
    expect(list.item('i2').style.transform).toBe('translateX(-100px)');
    list.move(1100);
    await nextTick();
    expect(list.api.drag.value?.foreign).toBe('b');
    for (const id of ['i0', 'i2', 'i3', 'i4']) expect(list.item(id).style.transform, id).toBe('');
  });

  it('takes the slot and what the owner keeps of it from the owner\'s land, given the point and the dragged item\'s rect as the start measured them', async () => {
    const land = vi.fn((_drag: PointerDrag, point: { x: number; y: number }, dragged: { left: number; width: number }) => ({ index: point.x > 300 ? 4 : 0, meta: { left: dragged.left } }));
    const list = mountReorder({ count: 10, land });
    list.grab('i1');
    list.move(160);
    await nextTick();
    expect(land).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'i1' }), { x: 160, y: 150 }, expect.objectContaining({ left: 110, width: SIZE }));
    expect(list.api.drag.value).toMatchObject({ target: 0, meta: { left: 110 } });
    // a scroll moves the point and the rect with the items
    list.scrollTo(SIZE * 2);
    await nextTick();
    expect(land).toHaveBeenLastCalledWith(expect.anything(), { x: 360, y: 150 }, expect.objectContaining({ left: 310 }));
    expect(list.api.drag.value).toMatchObject({ target: 4, meta: { left: 310 } });
  });

  it('drops what the owner kept of the slot when its land keeps nothing', async () => {
    const list = mountReorder({ land: (_drag, point) => (point.x > 200 ? { index: 2 } : { index: 0, meta: 'kept' }) });
    list.grab('i1');
    list.move(160);
    await nextTick();
    expect(list.api.drag.value?.meta).toBe('kept');
    list.move(260);
    await nextTick();
    expect(list.api.drag.value?.meta).toBeUndefined();
  });

  it('moves the siblings with no slide under reduced motion', async () => {
    document.documentElement.setAttribute('data-reduced-motion', '');
    try {
      const list = mountReorder();
      list.grab('i1');
      list.move(260);
      await nextTick();
      expect(list.item('i2').style.transform).toBe('translateX(-100px)');
      for (const id of ['i0', 'i2', 'i3', 'i4']) expect(list.item(id).classList.contains(ROOM), id).toBe(false);
    } finally {
      document.documentElement.removeAttribute('data-reduced-motion');
    }
  });
});

describe('a drag along a right-to-left row', () => {
  it('counts slots from the row\'s right edge and moves the item and the siblings making room the way the pointer goes', async () => {
    const list = mountReorder({ count: 3, rtl: true });
    // i1 spans 100 to 200 between i2 on its left and i0 on its right
    list.grab('i1');
    list.move(40);
    await nextTick();
    expect(list.api.drag.value?.target).toBe(2);
    expect(list.transforms()).toEqual({ i0: '', i1: 'translateX(-110px) scale(1.02)', i2: 'translateX(100px)' });
    list.move(270);
    await nextTick();
    expect(list.api.drag.value?.target).toBe(0);
    expect(list.transforms()).toEqual({ i0: 'translateX(-100px)', i1: 'translateX(120px) scale(1.02)', i2: '' });
  });

  it('follows the scroll toward the row\'s end, which runs scrollLeft below 0', async () => {
    const list = mountReorder({ count: 10, rtl: true });
    list.grab('i1');
    list.move(150);
    await nextTick();
    expect(list.api.drag.value?.target).toBe(1);
    // a scroll of one item toward the end carries the next slot under the still pointer
    list.scrollTo(-SIZE);
    await nextTick();
    expect(list.api.drag.value?.target).toBe(2);
    expect(list.item('i1').style.transform).toBe('translateX(-100px) scale(1.02)');
  });
});

describe('a drop', () => {
  it('slides an item the owner refuses back, and ends the drag once it is home', async () => {
    const list = mountReorder({ drop: async () => false });
    list.grab('i1');
    list.move(260);
    list.release(260);
    await flushPromises();
    expect(list.drop).toHaveBeenCalledTimes(1);
    expect(list.api.drag.value?.phase).toBe('returning');
    expect(list.transforms()).toEqual({ i0: '', i1: '', i2: '', i3: '', i4: '' });
    expect(list.item('i1').classList.contains(SETTLE)).toBe(true);
    list.settle('i1');
    await flushPromises();
    expect(list.api.drag.value).toBeUndefined();
    expect(list.item('i1').classList.contains(SETTLE)).toBe(false);
  });

  const slidBack = async (setup: Setup = {}): Promise<Reorder> => {
    const list = mountReorder({ ...setup, drop: async () => false });
    list.grab('i1');
    list.move(260);
    list.release(260);
    await flushPromises();
    return list;
  };

  it('ends the drag at once when its slide back runs no transition', async () => {
    const list = await slidBack({ settleTransitions: [] });
    expect(list.api.drag.value).toBeUndefined();
    expect(list.item('i1').classList.contains(SETTLE)).toBe(false);
  });

  it('ends the drag when a theme\'s transition rule replaces the slide back with another property\'s', async () => {
    const list = await slidBack({ settleTransitions: ['background-color'] });
    expect(list.api.drag.value).toBeUndefined();
  });

  it('ends the drag when its slide back is cancelled, as a theme switch cancels every transition', async () => {
    const list = await slidBack();
    expect(list.api.drag.value?.phase).toBe('returning');
    list.cancelSettle('i1');
    await flushPromises();
    expect(list.api.drag.value).toBeUndefined();
  });

  it('leaves a newer drag alone when an older slide back ends', async () => {
    const list = await slidBack();
    list.grab('i3');
    await nextTick();
    list.settle('i1');
    await flushPromises();
    expect(list.api.drag.value).toMatchObject({ id: 'i3', phase: 'dragging' });
  });

  it('takes a drop that fails as refused: it logs the failure, slides the item back, and the next drag starts', async () => {
    const failure = new Error('write failed');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const list = mountReorder({ drop: () => Promise.reject(failure) });
    list.grab('i1');
    list.move(260);
    list.release(260);
    await flushPromises();
    expect(error).toHaveBeenCalledWith(expect.any(String), failure);
    expect(list.api.drag.value?.phase).toBe('returning');
    list.settle('i1');
    list.grab('i3');
    await nextTick();
    expect(list.item('i3').getAttribute('data-dragging')).toBe('true');
  });

  it('keeps a saved item where it was let go until the owner publishes, and slides it back when that order moved nothing', async () => {
    const list = mountReorder();
    list.grab('i1');
    list.move(260);
    list.release(260);
    await flushPromises();
    expect(list.item('i1').getAttribute('data-dragging')).toBe('true');
    expect(list.item('i1').style.transform).toBe('translateX(110px) scale(1.02)');
    list.published.value = [...list.ids.value];
    await flushPromises();
    expect(list.api.drag.value?.phase).toBe('returning');
    expect(list.item('i1').hasAttribute('data-dragging')).toBe(false);
  });

  it('touches nothing of an owner that unmounted while its write ran', async () => {
    const write = deferred<boolean>();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const list = mountReorder({ drop: () => write.promise });
    list.grab('i1');
    list.move(260);
    list.release(260);
    mounted.splice(mounted.indexOf(list.wrapper), 1);
    list.wrapper.unmount();
    write.resolve(true);
    await flushPromises();
    expect(warn).not.toHaveBeenCalled();
  });

  it('swallows the click that ends a drag, and only that one', async () => {
    const list = mountReorder();
    list.grab('i1');
    list.move(260);
    list.release(260);
    list.item('i1').click();
    expect(list.clicked).not.toHaveBeenCalled();
    list.item('i2').click();
    expect(list.clicked).toHaveBeenCalledWith('i2');
  });

  it('lets the next click through when the click that ended a drag never reached the list', async () => {
    const list = mountReorder();
    list.grab('i1');
    list.move(260);
    list.release(260);
    // the click's task has passed
    await new Promise((resolve) => setTimeout(resolve, 0));
    list.item('i2').click();
    expect(list.clicked).toHaveBeenCalledWith('i2');
  });

  it('lets the click of the next press through when the click that ended a drag never reached the list', () => {
    const list = mountReorder();
    list.grab('i1');
    list.move(260);
    list.release(260);
    list.item('i2').dispatchEvent(list.pointer('pointerdown', 250));
    list.release(250);
    list.item('i2').click();
    expect(list.clicked).toHaveBeenCalledWith('i2');
  });
});

describe('a drag that ends without a drop', () => {
  const escape = (): KeyboardEvent => new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  const cancels: ReadonlyArray<readonly [string, (list: Reorder) => void]> = [
    ['Escape', () => document.body.dispatchEvent(escape())],
    ['a lost pointer capture', (list) => list.element.dispatchEvent(new PointerEvent('lostpointercapture', { bubbles: true, pointerId: 1 }))],
    ['the window losing focus', () => window.dispatchEvent(new Event('blur'))],
    ['a move with the primary button up', (list) => list.move(270, 0)],
    ['pointercancel', (list) => window.dispatchEvent(list.pointer('pointercancel', 270))],
  ];

  it.each(cancels)('slides the item back on %s, drops nothing at the release after, and lets the next drag start', async (_name, cancel) => {
    const list = mountReorder();
    list.grab('i1');
    list.move(260);
    await nextTick();
    cancel(list);
    await nextTick();
    expect(list.api.drag.value?.phase).toBe('returning');
    expect(list.item('i1').hasAttribute('data-dragging')).toBe(false);
    expect(list.transforms()).toEqual({ i0: '', i1: '', i2: '', i3: '', i4: '' });
    list.release(260);
    await flushPromises();
    expect(list.drop).not.toHaveBeenCalled();
    list.settle('i1');
    list.grab('i3');
    await nextTick();
    expect(list.item('i3').getAttribute('data-dragging')).toBe('true');
  });

  it('takes Escape from the page only while a drag runs', async () => {
    const list = mountReorder();
    const heard = vi.fn();
    document.addEventListener('keydown', heard);
    try {
      const idle = escape();
      document.body.dispatchEvent(idle);
      expect(idle.defaultPrevented).toBe(false);
      expect(heard).toHaveBeenCalledTimes(1);
      list.grab('i1');
      const during = escape();
      document.body.dispatchEvent(during);
      expect(during.defaultPrevented).toBe(true);
      expect(heard).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener('keydown', heard);
    }
  });

  it('forgets a press whose button went up unseen before the drag started, so a move with no button starts none', async () => {
    const list = mountReorder();
    list.item('i1').dispatchEvent(list.pointer('pointerdown', 150));
    list.move(152, 0);
    list.move(260, 0);
    await nextTick();
    expect(list.api.drag.value).toBeUndefined();
    expect(list.item('i1').hasAttribute('data-dragging')).toBe(false);
    list.grab('i3');
    await nextTick();
    expect(list.item('i3').getAttribute('data-dragging')).toBe('true');
  });

  it('keeps the drop when the release\'s own capture loss follows it, and a capture an item hands to the container', async () => {
    const write = deferred<boolean>();
    const list = mountReorder({ drop: () => write.promise });
    list.grab('i1');
    // a touch press's implicit capture moving from the item to the container
    list.item('i1').dispatchEvent(new PointerEvent('lostpointercapture', { bubbles: true, pointerId: 1 }));
    list.move(260);
    await nextTick();
    expect(list.api.drag.value?.phase).toBe('dragging');
    list.release(260);
    list.element.dispatchEvent(new PointerEvent('lostpointercapture', { bubbles: true, pointerId: 1 }));
    write.resolve(true);
    await flushPromises();
    expect(list.drop).toHaveBeenCalledTimes(1);
    expect(list.item('i1').getAttribute('data-dragging')).toBe('true');
  });
});

describe.each([false, true])('a drag over a list that changes under it (listed by the owner: %s)', (listed) => {
  it('slides the item back at the next move, and drops nothing', async () => {
    const list = mountReorder({ listed });
    list.grab('i1');
    list.move(260);
    await nextTick();
    list.ids.value = ['i0', 'i1', 'i3', 'i2', 'i4'];
    await nextTick();
    list.move(270);
    await nextTick();
    expect(list.api.drag.value?.phase).toBe('returning');
    list.release(270);
    await flushPromises();
    expect(list.drop).not.toHaveBeenCalled();
  });

  it('slides the item back at a release after the list changed, and drops nothing', async () => {
    const list = mountReorder({ listed });
    list.grab('i1');
    list.move(260);
    await nextTick();
    list.ids.value = ['i0', 'i1', 'i2', 'i3'];
    await nextTick();
    list.release(260);
    await flushPromises();
    expect(list.drop).not.toHaveBeenCalled();
    expect(list.api.drag.value?.phase).toBe('returning');
  });
});

describe.each(['x', 'y'] as const)('a drag along %s near the container\'s edges', (axis) => {
  const zone = (): number => remPx(DRAG_AUTO_SCROLL.edgeRem);
  const max = (): number => remPx(DRAG_AUTO_SCROLL.maxStepRem);

  it('scrolls the container each frame, faster the deeper the pointer, and moves the slot as the items scroll', async () => {
    const list = mountReorder({ axis, count: 10 });
    list.grab('i1');
    list.move(VIEW - zone() / 2);
    await nextTick();
    expect(list.api.drag.value?.target).toBe(2);
    expect(list.item('i2').style.transform).toBe(`translate${axis.toUpperCase()}(-100px)`);
    expect(frames.size).toBe(1);

    frame();
    const slow = Math.ceil(max() / 2);
    expect(list.position()).toBe(slow);
    list.move(VIEW + 10);
    frame();
    expect(list.position()).toBe(slow + max());

    // the pointer stays still while a scroll of one item more carries the next slot under it
    list.scrollTo(SIZE);
    await nextTick();
    expect(list.api.drag.value?.target).toBe(3);
    expect(list.item('i3').style.transform).toBe(`translate${axis.toUpperCase()}(-100px)`);
    // the dragged item stays under the pointer: its move plus the scroll
    expect(list.item('i1').style.transform).toContain(`translate${axis.toUpperCase()}(${VIEW + 10 - 150 + SIZE}px)`);
  });

  it('scrolls back toward the start near the start edge, and stops at the container\'s end', () => {
    const list = mountReorder({ axis, count: 10 });
    list.grab('i1');
    list.scrollTo(10);
    list.move(-20);
    frame();
    expect(list.position()).toBe(0);
    frame();
    expect(frames.size).toBe(0);
  });

  it('stops scrolling when the pointer leaves the zone, and on a drop', () => {
    const list = mountReorder({ axis, count: 10 });
    list.grab('i1');
    list.move(VIEW);
    frame();
    list.move(VIEW / 2);
    expect(frames.size).toBe(0);

    list.move(VIEW);
    expect(frames.size).toBe(1);
    list.release(VIEW);
    expect(frames.size).toBe(0);
    expect(list.drop).toHaveBeenCalledTimes(1);
  });

  it('stops scrolling on a cancel, and when the owner unmounts', () => {
    const list = mountReorder({ axis, count: 10 });
    list.grab('i1');
    list.move(VIEW);
    expect(frames.size).toBe(1);
    window.dispatchEvent(new Event('blur'));
    expect(frames.size).toBe(0);

    const other = mountReorder({ axis, count: 10 });
    other.grab('i1');
    other.move(VIEW);
    expect(frames.size).toBe(1);
    mounted.splice(mounted.indexOf(other.wrapper), 1);
    other.wrapper.unmount();
    expect(frames.size).toBe(0);
  });

  it('scrolls nothing in a container whose items fit', () => {
    const list = mountReorder({ axis, count: 3 });
    list.grab('i1');
    list.move(VIEW);
    expect(frames.size).toBe(0);
  });
});
