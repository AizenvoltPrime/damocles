import { nextTick, ref, shallowRef, watch, type Ref } from 'vue';
import { useEventListener } from '@vueuse/core';
import { useDragAutoScroll } from '@/composables/useDragAutoScroll';
import { prefersReducedMotion } from '@/utils/reducedMotion';
import { indexForSlot, mirrored, movedItem, runsBackward, slotAt, slotLine, type Axis, type ItemRect } from './reorder';
import { slideFrom } from './slide';

// motion.css's slide of a row or tab to its new place
const SLIDE_CLASSES = ['t-row-move'];

export interface ReorderFeedbackOptions {
  // the element that scrolls the items
  readonly scroller: Readonly<Ref<HTMLElement | null>>;
  readonly axis: Axis;
  // the owner's published order
  readonly order: () => readonly string[];
  readonly element: (id: string) => HTMLElement | null;
  readonly nameOf: (id: string) => string;
  // asks the owner to move the item, resolving once its write settled: true where the owner saved it and its next published
  // order shows it, false where it refused; nothing moves here until the owner publishes the order
  readonly move: (id: string, toIndex: number) => Promise<boolean>;
  // "{name} moved to position {position} of {count}"
  readonly announce: (name: string, position: number, count: number) => string;
  // false where the owner's list slides its moved items itself (a TransitionGroup's move class)
  readonly slide?: boolean;
}

/**
 * What a reorder shows around the owner's order: the drop line, a scroll near the scroller's edges during a native drag, the slide of
 * a moved item once the owner publishes the move (none under reduced motion), the move's announcement, and keyboard steps.
 */
export function useReorderFeedback(options: ReorderFeedbackOptions) {
  const { axis } = options;
  // px along the axis in the items' offset parent where the drop line is drawn; null for none
  const line = shallowRef<number | null>(null);
  const announcement = ref('');

  // The index a drop of `id` at `point` gives it, and the line marking it; null where it stays.
  function landing(id: string, point: { readonly x: number; readonly y: number }): { readonly index: number; readonly line: number } | null {
    const order = options.order();
    const from = order.indexOf(id);
    const items = order.map(options.element);
    if (from < 0 || items.some((item) => !item)) return null;
    const shown = items as HTMLElement[];
    // a right-to-left row is read mirrored, so its first item counts from its right edge
    const scroller = options.scroller.value;
    const sign = scroller && runsBackward(scroller, axis) ? -1 : 1;
    const oriented = (rect: ItemRect): ItemRect => (sign < 0 ? mirrored(rect) : rect);
    const slot = slotAt(shown.map((item) => oriented(item.getBoundingClientRect())), { x: sign * point.x, y: point.y }, axis);
    const index = indexForSlot(from, slot);
    if (index === null) return null;
    const offsets = shown.map((item) => oriented({ left: item.offsetLeft, top: item.offsetTop, width: item.offsetWidth, height: item.offsetHeight }));
    return { index, line: sign * slotLine(offsets, slot, axis) };
  }

  const edge = useDragAutoScroll(options.scroller, axis);
  // the drag over the items, whose slot moves under it as they scroll
  let hovering: { readonly id: string; readonly point: { readonly x: number; readonly y: number } } | undefined;
  useEventListener(options.scroller, 'scroll', () => {
    if (hovering) line.value = landing(hovering.id, hovering.point)?.line ?? null;
  }, { passive: true });

  /** A drag of `id` over `point`: draws the line and scrolls near an edge; false where a drop there moves nothing. */
  function over(id: string, point: { readonly x: number; readonly y: number }): boolean {
    const at = landing(id, point);
    hovering = { id, point };
    line.value = at?.line ?? null;
    edge.onDragOver({ clientX: point.x, clientY: point.y });
    return at !== null;
  }

  function leave(): void {
    hovering = undefined;
    line.value = null;
    edge.stop();
  }

  /** A drop of `id` at `point`: asks the owner for the move; false where it moves nothing. */
  function drop(id: string, point: { readonly x: number; readonly y: number }): boolean {
    const at = landing(id, point);
    leave();
    if (!at) return false;
    void move(id, at.index);
    return true;
  }

  // The item the last move here asked for: a swap of two neighbours reads as a move of either, so the announcement names this one.
  let requested: string | undefined;

  /** Asks the owner to move `id` to `toIndex`, as a drop or a key does; resolves as the owner's write settles, false where refused. */
  async function move(id: string, toIndex: number): Promise<boolean> {
    requested = id;
    let saved = false;
    try {
      saved = await options.move(id, toIndex);
    } catch (error) {
      console.error('[shell] a reorder write failed', error);
    }
    // a refused move publishes no order of its own, so a later one is not announced as this
    if (!saved && requested === id) requested = undefined;
    return saved;
  }

  /** Moves `id` one place back (-1) or on (1); false at either end. */
  function step(id: string, delta: -1 | 1): boolean {
    const order = options.order();
    const from = order.indexOf(id);
    const to = from + delta;
    if (from < 0 || to < 0 || to >= order.length) return false;
    void move(id, to);
    return true;
  }

  // Measured before the DOM follows the published order (pre flush), so each item slides from where it stood.
  let published = [...options.order()];
  watch(() => options.order().join('\n'), () => {
    const before = published;
    published = [...options.order()];
    const asked = requested !== undefined && before.length === published.length && published.includes(requested) && before.indexOf(requested) !== published.indexOf(requested) ? { id: requested, index: published.indexOf(requested) } : undefined;
    requested = undefined;
    const moved = asked ?? movedItem(before, published);
    if (!moved) return;
    const focused = document.activeElement;
    const keepFocus = focused instanceof HTMLElement && options.element(moved.id)?.contains(focused) === true ? focused : undefined;
    const rects = options.slide !== false && !prefersReducedMotion()
      ? new Map(published.flatMap((id) => {
        const element = options.element(id);
        return element ? [[id, element.getBoundingClientRect()] as const] : [];
      }))
      : undefined;
    // emptied first, so a second identical move is announced again
    announcement.value = '';
    const message = options.announce(options.nameOf(moved.id), moved.index + 1, published.length);
    void nextTick(() => {
      if (keepFocus && document.activeElement !== keepFocus) keepFocus.focus({ preventScroll: true });
      if (rects) {
        slideFrom([...rects].flatMap(([id, from]) => {
          const element = options.element(id);
          return element ? [{ element, from, classes: SLIDE_CLASSES }] : [];
        }));
      }
      announcement.value = message;
    });
  }, { flush: 'pre' });

  return { line, announcement, holding: edge.holding, over, leave, drop, step, move };
}
