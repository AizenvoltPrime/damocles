// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, ref } from 'vue';
import { mount, type VueWrapper } from '@vue/test-utils';
import { revealDockItem, useKeepWholeInView } from '@/composables/useKeepWholeInView';
import { installResizeObserver, type FakeResize } from '@/__tests__/resize-observer';

// The chat page's scroll margin of a gated dock item (App.vue), which a reveal keeps clear of the page's edges.
const MARGIN = 12;
const VIEW = 600;

const mounted: VueWrapper[] = [];
let resizes: FakeResize;

beforeEach(() => {
  resizes = installResizeObserver();
});
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.replaceChildren();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

interface Item {
  readonly element: HTMLElement;
  readonly restarts: () => number;
  /** Where its top is drawn in the page, and its height. */
  readonly drawn: () => { readonly top: number; readonly height: number };
  readonly whole: () => boolean;
}

/**
 * A 600px page that scrolls and holds its rows in one box, as the chat page does. `layout` gives each item its offset in the
 * page and its height, which a test changes with `change`; scrolling follows `scrollIntoView`'s `block: 'nearest'`.
 */
function chatPage() {
  const page = document.createElement('div');
  page.style.overflowY = 'auto';
  Object.defineProperty(page, 'clientHeight', { configurable: true, value: VIEW });
  const content = document.createElement('div');
  page.append(content);
  document.body.append(page);
  const layout = new Map<Element, { top: number; height: number }>();
  const reveals: HTMLElement[] = [];
  let afterReveal: (() => void) | undefined;

  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const box = layout.get(this);
    return DOMRect.fromRect({ x: 0, y: box ? box.top - page.scrollTop : 0, width: 100, height: this === page ? VIEW : box?.height ?? 0 });
  });
  vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function (this: HTMLElement, options?: boolean | ScrollIntoViewOptions) {
    expect(options).toEqual({ block: 'nearest', container: 'nearest' });
    reveals.push(this);
    const { top, height } = layout.get(this)!;
    const [start, end] = [top - MARGIN, top + height + MARGIN];
    if (start < page.scrollTop) page.scrollTop = Math.max(0, start);
    else if (end > page.scrollTop + VIEW) page.scrollTop = end - VIEW;
    if (afterReveal) queueMicrotask(afterReveal);
  });

  return {
    page, content, reveals,
    /** `growsTo`: the height the item takes right after it is revealed, before the observer first reports it. */
    async show(top: number, height: number, { prompt = true, growsTo = height } = {}): Promise<Item> {
      let restarts = 0;
      const Card = defineComponent({
        setup() {
          const root = ref<HTMLElement | null>(null);
          useKeepWholeInView(root, () => {
            restarts += 1;
          });
          return () => h('section', { ref: root, ...(prompt ? { 'data-dock-prompt': '' } : {}), onVnodeMounted: ({ el }: { el: unknown }) => place(el as HTMLElement) });
        },
      });
      const place = (element: HTMLElement): void => {
        layout.set(element, { top, height });
        Object.defineProperty(element, 'offsetTop', { configurable: true, get: () => layout.get(element)!.top });
      };
      const holder = document.createElement('div');
      content.append(holder);
      const wrapper = mount(Card, { attachTo: holder });
      mounted.push(wrapper);
      const element = wrapper.element as HTMLElement;
      afterReveal = () => void layout.set(element, { top, height: growsTo });
      await nextTick();
      afterReveal = undefined;
      return {
        element,
        restarts: () => restarts,
        drawn: () => ({ top: layout.get(element)!.top - page.scrollTop, height: layout.get(element)!.height }),
        whole: () => {
          const drawn = layout.get(element)!.top - page.scrollTop;
          return drawn >= 0 && drawn + layout.get(element)!.height <= VIEW;
        },
      };
    },
    /** A change of layout: `by` moves each item, or gives it a new height; `scrolled` is what the browser itself did to the scroll. */
    change(items: readonly Item[], by: { readonly push?: number; readonly height?: number }, scrolled = 0): void {
      for (const { element } of items) {
        const box = layout.get(element)!;
        layout.set(element, { top: box.top + (by.push ?? 0), height: by.height ?? box.height });
      }
      page.scrollTop += scrolled;
      resizes.resize(content, ...items.map((item) => item.element));
    },
    scroll(top: number): void {
      page.scrollTop = top;
      page.dispatchEvent(new Event('scroll'));
    },
  };
}

describe('a dock item shown past the fold', () => {
  it('is brought whole into view, scrolling only the page, and is watched by its border box up to that page', async () => {
    const { page, content, reveals, show } = chatPage();
    const card = await show(500, 300);
    expect(card.whole()).toBe(true);
    expect(card.drawn().top + 300).toBe(VIEW - MARGIN);
    expect(reveals).toEqual([card.element]);
    for (const box of [card.element, content, page]) expect(resizes.optionsOf(box)).toEqual([{ box: 'border-box' }]);
    expect(resizes.observed()).not.toContain(document.body);
  });

  it('stays watched only while it is shown', async () => {
    const { show, change } = chatPage();
    const card = await show(100, 200);
    mounted.pop()!.unmount();
    expect(resizes.observed()).toEqual([]);
    change([card], { push: 900 });
    expect(card.restarts()).toBe(0);
  });
});

describe('a change of layout', () => {
  it.each([0, 250])('brings an item it pushes past the fold whole into view again, and starts its hold again, at scroll %i', async (scroll) => {
    const { show, change, scroll: scrollTo } = chatPage();
    const card = await show(scroll + 380, 200);
    scrollTo(scroll);
    const shown = card.restarts();
    change([card], { push: 70 });
    expect(card.whole()).toBe(true);
    expect(card.restarts()).toBeGreaterThan(shown);
  });

  it('starts the hold again of an item it moves though nothing needs to scroll', async () => {
    const { page, show, change } = chatPage();
    const card = await show(200, 200);
    change([card], { push: 60 });
    expect(page.scrollTop).toBe(0);
    expect(card.restarts()).toBe(1);
  });

  it('brings an item that grows past the fold whole into view again', async () => {
    const { show, change } = chatPage();
    const card = await show(380, 200);
    change([card], { height: 280 });
    expect(card.whole()).toBe(true);
  });

  // a page in the background draws no frame, so the observer first reports a card that has already grown
  it('counts growth from the reveal, not from the first report', async () => {
    const { show } = chatPage();
    const card = await show(380, 200, { growsTo: 320 });
    expect(card.drawn().height).toBe(320);
    expect(card.whole()).toBe(true);
  });

  it.each([{ push: 0.6 }, { height: 200.6 }])('takes %o for rounding', async (by) => {
    const { reveals, show, change } = chatPage();
    const card = await show(200, 200);
    reveals.length = 0;
    change([card], by);
    expect(reveals).toEqual([]);
    expect(card.restarts()).toBe(0);
  });

  it('leaves an item out of view before it where it is, below the fold or above the page, at any scroll', async () => {
    const { page, reveals, show, change, scroll } = chatPage();
    const card = await show(700, 200);
    reveals.length = 0;
    scroll(100);
    change([card], { push: 70 });
    expect([page.scrollTop, reveals]).toEqual([100, []]);
    scroll(990);
    change([card], { push: -20 });
    expect([page.scrollTop, reveals]).toEqual([990, []]);
  });

  // Chromium anchors a scroll that is not at the top: a row mounting above moves the scroll with it and nothing on the screen
  it('is none where the browser kept the item where it was drawn', async () => {
    const { page, reveals, show, change, scroll } = chatPage();
    const card = await show(640, 200);
    const shown = card.restarts();
    reveals.length = 0;
    scroll(20);
    change([card], { push: 70 }, 70);
    expect([page.scrollTop, reveals, card.restarts()]).toEqual([90, [], shown]);
  });

  // the page can no longer scroll as far once its content shrinks, so the item is drawn lower with its offset unchanged
  it('starts the hold again of an item the browser scrolled as the page got shorter', async () => {
    const { show, change, scroll } = chatPage();
    const card = await show(500, 200);
    scroll(300);
    const shown = card.restarts();
    change([card], {}, -120);
    expect(card.drawn().top).toBe(320);
    expect(card.restarts()).toBe(shown + 1);
  });
});

describe('the user\'s own scroll', () => {
  it('reveals nothing, and is where the next change of layout finds the item', async () => {
    const { page, content, reveals, show, scroll } = chatPage();
    const card = await show(500, 300);
    const shown = card.restarts();
    reveals.length = 0;
    scroll(0);
    resizes.resize(content);
    expect([page.scrollTop, reveals, card.restarts()]).toEqual([0, [], shown]);
  });
});

describe('two dock items', () => {
  it('both start their hold again when the reveal of one moves them under the pointer', async () => {
    const { show, reveals } = chatPage();
    const strip = await show(100, 50, { prompt: false });
    expect(strip.restarts()).toBe(0);

    const card = await show(500, 300);
    expect(reveals.at(-1)).toBe(card.element);
    expect(strip.restarts()).toBe(1);
    expect(card.restarts()).toBe(1);
  });

  it('keep their hold when a reveal moves nothing', async () => {
    const { show } = chatPage();
    const strip = await show(100, 50, { prompt: false });
    const card = await show(200, 200);
    revealDockItem(card.element);
    expect([strip.restarts(), card.restarts()]).toEqual([0, 0]);
  });

  it('both start their hold again when a change of layout moves them', async () => {
    const { show, change } = chatPage();
    const card = await show(200, 200);
    const strip = await show(410, 50, { prompt: false });
    change([card, strip], { push: 40 });
    expect([card.restarts(), strip.restarts()]).toEqual([1, 1]);
  });

  it('leave the page to the prompt where it is too short for both, as the strip shows and as a change of layout moves them', async () => {
    const { show, change } = chatPage();
    const card = await show(300, 400);
    const strip = await show(708, 220, { prompt: false });
    expect([card.whole(), strip.whole()]).toEqual([true, false]);
    change([card, strip], { push: 30 });
    expect([card.whole(), strip.whole()]).toEqual([true, false]);
  });

  it('leave a prompt the user scrolled out of view there when the strip shows', async () => {
    const { page, show, scroll } = chatPage();
    const card = await show(700, 400);
    scroll(0);
    const strip = await show(500, 180, { prompt: false });
    expect(strip.whole()).toBe(true);
    expect(card.drawn().top).toBeGreaterThan(0);
    expect(page.scrollTop).toBe(500 + 180 + MARGIN - VIEW);
  });
});
