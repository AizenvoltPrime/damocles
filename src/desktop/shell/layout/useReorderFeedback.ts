import { nextTick, onScopeDispose, readonly, ref, shallowRef, watch, type Ref } from 'vue';
import { useEventListener } from '@vueuse/core';
import { useDragAutoScroll } from '@/composables/useDragAutoScroll';
import { prefersReducedMotion } from '@/utils/reducedMotion';
import { indexForSlot, layoutBox, mirrored, movedItem, runsBackward, slotAt, type Axis, type ItemRect } from './reorder';
import { slideFrom } from './slide';

// motion.css's slide of a row or tab to its new place
const SLIDE_CLASSES = ['t-row-move'];
// ms of motion.css's t-gap-move, which items keep while a closed gap lets them slide home
export const GAP_SLIDE_MS = 160;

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

// The items' layout boxes as one drag event found them, read along the axis toward the list's end; no transform (a gap's
// shift, a slide in flight) moves them.
interface Measured {
  readonly ids: readonly string[];
  readonly rects: readonly ItemRect[];
  // -1 for a right-to-left row, whose x runs against its order
  readonly sign: 1 | -1;
  // the least px between neighbouring items
  readonly spacing: number;
}

// The gap a drag opens: for the dragged item `id`, the index it takes once dropped; for an item from outside (id null), the slot
// it goes in at. `size` is the px along the axis it takes.
interface Gap {
  readonly id: string | null;
  readonly index: number;
  readonly size: number;
}

/**
 * What a reorder shows around the owner's order: the gap a native drag opens where the item lands (its neighbours slide aside,
 * with no slide under reduced motion, and the dragged item's own slot closes a frame after the drag reaches the items), a scroll
 * near the scroller's edges, the slide of a moved item once the owner publishes the move, the move's announcement, and keyboard
 * steps. An item dropped in from outside the list (overInsert, dropInsert) opens a gap as wide as the list's middle-sized item,
 * and is announced once the owner publishes it. A dropped item waits in its gap until the owner publishes or refuses the move.
 */
export function useReorderFeedback(options: ReorderFeedbackOptions) {
  const { axis } = options;
  const announcement = ref('');
  const gap = shallowRef<Gap | null>(null);
  // the dragged item whose slot has closed: the owner hides it, the drag image standing for it
  const collapsedId = shallowRef<string | null>(null);
  // whether the items take motion.css's t-gap-move as they move aside or back
  const sliding = ref(false);
  let measured: Measured | undefined;
  // the drop waiting for the owner's next published order
  let settling: object | undefined;
  let liftFrame: number | undefined;
  let slideTimer: ReturnType<typeof setTimeout> | undefined;

  const startOf = (rect: ItemRect): number => (axis === 'x' ? rect.left : rect.top);
  const sizeOf = (rect: ItemRect): number => (axis === 'x' ? rect.width : rect.height);
  const endOf = (rect: ItemRect): number => startOf(rect) + sizeOf(rect);

  // In client px, so the point needs no conversion; each drag event measures again, as a scroll since moves the items.
  function measure(): Measured | undefined {
    const ids = options.order();
    const items = ids.map(options.element);
    if (items.some((item) => !item)) return undefined;
    const scroller = options.scroller.value;
    const sign = scroller && runsBackward(scroller, axis) ? -1 : 1;
    const rects = (items as HTMLElement[]).map((item) => {
      const rect = layoutBox(item);
      return sign < 0 ? mirrored(rect) : rect;
    });
    const spacing = rects.length > 1 ? Math.min(...rects.slice(1).map((rect, at) => startOf(rect) - endOf(rects[at]!))) : 0;
    measured = { ids: [...ids], rects, sign, spacing };
    return measured;
  }

  // The slot, 0 to the item count, a client point falls in.
  function slotOf(found: Measured, point: { readonly x: number; readonly y: number }): number {
    return slotAt(found.rects, { x: found.sign * point.x, y: point.y }, axis);
  }

  function setGap(next: Gap | null): void {
    const now = gap.value;
    if (now === next || (now && next && now.id === next.id && now.index === next.index && now.size === next.size)) return;
    gap.value = next;
  }

  function lift(id: string): void {
    if (collapsedId.value === id || liftFrame !== undefined) return;
    liftFrame = requestAnimationFrame(() => {
      liftFrame = undefined;
      if (gap.value?.id === id) collapsedId.value = id;
    });
  }

  function open(): void {
    clearTimeout(slideTimer);
    sliding.value = !prefersReducedMotion();
  }

  // The items slide home, keeping t-gap-move until they are there.
  function close(): void {
    settling = undefined;
    if (liftFrame !== undefined) cancelAnimationFrame(liftFrame);
    liftFrame = undefined;
    measured = undefined;
    setGap(null);
    collapsedId.value = null;
    clearTimeout(slideTimer);
    if (sliding.value) slideTimer = setTimeout(() => (sliding.value = false), GAP_SLIDE_MS);
  }

  // The owner's published order places every item where the gap drew it, so nothing slides.
  function settle(): void {
    close();
    clearTimeout(slideTimer);
    sliding.value = false;
  }

  // The drag over the items, whose slot moves under it as they scroll; id null for an item from outside the list.
  let hovering: { readonly id: string | null; readonly point: { readonly x: number; readonly y: number } } | undefined;

  // Opens the gap for `hovering`; false where a drop there moves nothing.
  function place(): boolean {
    const drag = hovering;
    const found = drag && measure();
    if (!drag || !found) {
      setGap(null);
      return false;
    }
    const slot = slotOf(found, drag.point);
    if (drag.id === null) {
      const sizes = found.rects.map(sizeOf).sort((a, b) => a - b);
      setGap({ id: null, index: slot, size: (sizes[Math.floor((sizes.length - 1) / 2)] ?? 0) + found.spacing });
      open();
      return true;
    }
    const from = found.ids.indexOf(drag.id);
    if (from < 0) {
      setGap(null);
      return false;
    }
    const to = indexForSlot(from, slot);
    setGap({ id: drag.id, index: to ?? from, size: sizeOf(found.rects[from]!) + found.spacing });
    lift(drag.id);
    open();
    return to !== null;
  }

  /** Px along the axis, in client px, that the item `id` is drawn moved by: aside for a gap, or the dragged item into its gap. */
  function shiftOf(id: string): number {
    const open = gap.value;
    const found = measured;
    const at = found ? found.ids.indexOf(id) : -1;
    if (!open || !found || at < 0) return 0;
    if (open.id === null) return at >= open.index ? found.sign * open.size : 0;
    // nothing moves until the dragged item's slot closes
    if (collapsedId.value !== open.id) return 0;
    const from = found.ids.indexOf(open.id);
    const to = open.index;
    const { rects } = found;
    if (at === from) return found.sign * (to > from ? endOf(rects[to]!) - endOf(rects[from]!) : to < from ? startOf(rects[to]!) - startOf(rects[from]!) : 0);
    if (from < to && at > from && at <= to) return -found.sign * open.size;
    if (to < from && at >= to && at < from) return found.sign * open.size;
    return 0;
  }

  const edge = useDragAutoScroll(options.scroller, axis);
  useEventListener(options.scroller, 'scroll', () => {
    if (hovering) place();
  }, { passive: true });
  onScopeDispose(() => {
    if (liftFrame !== undefined) cancelAnimationFrame(liftFrame);
    clearTimeout(slideTimer);
  });

  // A new drag over the items ends the wait of a drop the owner never published.
  function hover(id: string | null, point: { readonly x: number; readonly y: number }): void {
    if (settling) close();
    hovering = { id, point };
    edge.onDragOver({ clientX: point.x, clientY: point.y });
  }

  /** A drag of `id` over `point`: opens its gap and scrolls near an edge; false where a drop there moves nothing. */
  function over(id: string, point: { readonly x: number; readonly y: number }): boolean {
    hover(id, point);
    return place();
  }

  /** A drag of an item from outside the list over `point`: opens a gap where it would go in and scrolls near an edge. */
  function overInsert(point: { readonly x: number; readonly y: number }): void {
    hover(null, point);
    place();
  }

  /**
   * A drop at `point` of an item from outside the list, which `put` asks the owner to publish as `id` at the index it goes in
   * at (null while an item is not rendered, with no gap), resolving as `move` does: the gap waits for the owner's order, or
   * closes where `put` answers false.
   */
  function dropInsert(id: string, point: { readonly x: number; readonly y: number }, put: (index: number | null) => Promise<boolean>): void {
    if (settling) close();
    hovering = { id: null, point };
    place();
    const landing = gap.value?.id === null ? gap.value : null;
    hovering = undefined;
    edge.stop();
    inserting = id;
    if (!landing) close();
    holdUntilPublished(landing !== null, put(landing?.index ?? null));
  }

  // A held gap waits for the owner's next order, which settles it, or closes on a refusal.
  function holdUntilPublished(hold: boolean, answer: Promise<boolean>): void {
    const ticket = {};
    if (hold) settling = ticket;
    void answer.catch((error: unknown) => {
      console.error('[shell] a reorder write failed', error);
      return false;
    }).then((saved) => {
      if (!saved && settling === ticket) close();
    });
  }

  /** The drag left the items or ended: the gap closes, except a dropped item's, which waits for the owner's order. */
  function leave(): void {
    hovering = undefined;
    edge.stop();
    if (!settling) close();
  }

  /** A drop of `id` at `point`: asks the owner for the move, the item waiting in its gap; false where it moves nothing. */
  function drop(id: string, point: { readonly x: number; readonly y: number }): boolean {
    if (settling) close();
    hovering = { id, point };
    const moves = place();
    const landing = gap.value;
    hovering = undefined;
    edge.stop();
    if (!moves || !landing) {
      close();
      return false;
    }
    holdUntilPublished(true, move(id, landing.index));
    return true;
  }

  // The item the last move here asked for: a swap of two neighbours reads as a move of either, so the announcement names this one.
  let requested: string | undefined;
  // the item the last drop from outside the list put in, announced when the next published order first lists it
  let inserting: string | undefined;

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
    if (settling) settle();
    const before = published;
    published = [...options.order()];
    const asked = requested !== undefined && before.length === published.length && published.includes(requested) && before.indexOf(requested) !== published.indexOf(requested) ? { id: requested, index: published.indexOf(requested) } : undefined;
    const inserted = inserting !== undefined && !before.includes(inserting) && published.includes(inserting) ? { id: inserting, index: published.indexOf(inserting) } : undefined;
    requested = undefined;
    inserting = undefined;
    const moved = asked ?? inserted ?? movedItem(before, published);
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

  return { announcement, holding: edge.holding, shiftOf, collapsedId: readonly(collapsedId), sliding: readonly(sliding), over, overInsert, leave, drop, dropInsert, step, move };
}
