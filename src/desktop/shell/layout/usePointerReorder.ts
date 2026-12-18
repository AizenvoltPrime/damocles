import { getCurrentScope, nextTick, ref, watch, type Ref, type WatchSource } from 'vue';
import { useEventListener } from '@vueuse/core';
import { useDragAutoScroll } from '@/composables/useDragAutoScroll';
import { remPx } from '@/composables/useRemPx';
import { prefersReducedMotion } from '@/utils/reducedMotion';
import { mirrored, runsBackward, sameOrder, slotAt, type Axis, type ItemRect } from './reorder';

export type Point = { readonly x: number; readonly y: number };

/**
 * A pointer drag of one item among its siblings, which carry `data-drag-id`. Its px along the axis count toward the row's end:
 * client px, negated on the x axis of a right-to-left container.
 */
export interface PointerDrag {
  readonly id: string;
  readonly pointerId: number;
  // px along the axis where the press started
  readonly start: number;
  // the zone the item stays in; a drop over another zone is the owner's to refuse
  readonly zone?: string;
  started: boolean;
  phase: 'dragging' | 'returning' | 'committing';
  siblings: string[];
  // the siblings' and zones' rects as the drag started; the container's scroll since moves them
  rects: ItemRect[];
  zones: { key: string; rect: ItemRect }[];
  // px the container had scrolled from its start as the drag started
  scrollStart: number;
  index: number;
  // the item's index among its siblings once dropped
  target: number;
  // px the siblings between the old and new place move to make room
  room: number;
  offset: number;
  // a zone other than the item's under the pointer
  foreign?: string;
  // what the owner's `land` keeps of the slot
  meta?: unknown;
}

export interface PointerReorderOptions {
  // the element that holds and scrolls the items; a drag near its edges scrolls it
  readonly container: Readonly<Ref<HTMLElement | null>>;
  readonly axis: Axis;
  // how a drag shows its slot: the siblings slide aside with `moveClass` (none under reduced motion), or they stay and the owner
  // marks it
  readonly slot: { readonly kind: 'room'; readonly moveClass: string } | { readonly kind: 'line' };
  // the items a drag moves among, in order, with their client rects now; by default the pressed item's rendered siblings,
  // which a virtual list holds only some of
  readonly items?: () => ReadonlyArray<{ readonly id: string; readonly rect: ItemRect }>;
  // the item a primary press on `target` drags, and its zone; undefined where a press starts no drag
  readonly pressed: (target: HTMLElement) => { readonly id: string; readonly zone?: string } | undefined;
  // the zones a drag with a zone measures as it starts
  readonly zones?: () => ReadonlyArray<{ readonly key: string; readonly element: HTMLElement }>;
  // the owner's write of the drop, resolving once the write settled: false (or a rejection) slides the item back, true leaves it
  // where it was let go until `published` changes
  readonly drop: (drag: PointerDrag) => Promise<boolean>;
  // the owner's published order
  readonly published: WatchSource;
  // the dropped item's slide back
  readonly settleClass: string;
  // once, as the press moves past the threshold and the drag starts
  readonly onStart?: (drag: PointerDrag) => void;
  // where the drag lands, given the point and the dragged item's rect in the coordinates of `drag.rects`: its index among the
  // siblings once dropped, and what the drag keeps as `meta`; by default the slot past every sibling whose first half the point
  // has passed
  readonly land?: (drag: PointerDrag, point: Point, dragged: ItemRect) => { readonly index: number; readonly meta?: unknown };
}

/**
 * Pointer drag reorder for an in-shell list: the item follows the pointer, its siblings make room or the owner marks the slot,
 * the container scrolls near its edges, and a drop the owner refuses slides back, as does a drag that Escape, a lost pointer
 * capture, a lost window focus or a release the page never saw ends, or one over a list that changed under it. The order
 * changes only when the owner publishes it.
 */
export function usePointerReorder(options: PointerReorderOptions) {
  const { axis } = options;
  // -1 on the x axis of a right-to-left container, whose items run toward the left; set as a press starts a drag
  let sign: 1 | -1 = 1;
  const along = (point: Point): number => (axis === 'x' ? sign * point.x : point.y);
  const startOf = (rect: ItemRect): number => (axis === 'x' ? rect.left : rect.top);
  const sizeOf = (rect: ItemRect): number => (axis === 'x' ? rect.width : rect.height);
  const oriented = (rect: ItemRect): ItemRect => (sign < 0 ? mirrored(rect) : rect);
  // px scrolled from the container's start: Chromium's right-to-left scrollLeft runs from 0 down to minus its end
  const scrollOf = (element: HTMLElement): number => (axis === 'x' ? sign * element.scrollLeft : element.scrollTop);
  const pointOf = (event: PointerEvent): Point => ({ x: event.clientX, y: event.clientY });
  const drag = ref<PointerDrag | undefined>();
  const edge = useDragAutoScroll(options.container, axis);
  // client px of the dragging pointer
  let pointer: Point | undefined;
  let clickAfterDrag = false;

  function onPointerDown(event: PointerEvent): void {
    clickAfterDrag = false;
    if (drag.value?.phase === 'returning') drag.value = undefined;
    const container = options.container.value;
    if (event.button !== 0 || drag.value || !container) return;
    const item = options.pressed(event.target as HTMLElement);
    if (!item) return;
    sign = runsBackward(container, axis) ? -1 : 1;
    drag.value = {
      id: item.id,
      pointerId: event.pointerId,
      start: along(pointOf(event)),
      ...(item.zone !== undefined ? { zone: item.zone } : {}),
      started: false,
      phase: 'dragging',
      siblings: [],
      rects: [],
      zones: [],
      scrollStart: 0,
      index: 0,
      target: 0,
      room: 0,
      offset: 0,
    };
  }

  function renderedSiblings(id: string): HTMLElement[] {
    const element = options.container.value?.querySelector<HTMLElement>(`[data-drag-id="${CSS.escape(id)}"]`);
    return element?.parentElement ? [...element.parentElement.querySelectorAll<HTMLElement>(':scope > [data-drag-id]')] : [];
  }

  // The ids of the items a drag of `id` moves among now, which a drag compares with those it started among.
  const itemIds = (id: string): string[] => (options.items ? options.items().map((item) => item.id) : renderedSiblings(id).map((sibling) => sibling.dataset.dragId!));

  function startDrag(current: PointerDrag): void {
    const container = options.container.value;
    const items = options.items?.() ?? renderedSiblings(current.id).map((sibling) => ({ id: sibling.dataset.dragId!, rect: sibling.getBoundingClientRect() }));
    const index = items.findIndex((item) => item.id === current.id);
    if (!container || index < 0) {
      drag.value = undefined;
      return;
    }
    const rects = items.map((item) => oriented(item.rect));
    // the least space between neighbours, so an element between two items (a group's chip) never counts as their gap
    const gap = rects.length > 1 ? Math.min(...rects.slice(1).map((rect, at) => startOf(rect) - startOf(rects[at]!) - sizeOf(rects[at]!))) : 0;
    current.started = true;
    current.siblings = items.map((item) => item.id);
    current.rects = rects;
    current.scrollStart = scrollOf(container);
    current.index = index;
    current.target = index;
    current.room = sizeOf(rects[index]!) + gap;
    current.zones = current.zone === undefined ? [] : (options.zones?.() ?? []).map(({ key, element: zone }) => ({ key, rect: oriented(zone.getBoundingClientRect()) }));
    container.setPointerCapture(current.pointerId);
    options.onStart?.(current);
  }

  // Places the item under `point` and finds its slot and zone, in the rects measured at the start moved by the scroll since;
  // a list that changed since the start slides the item back.
  function follow(current: PointerDrag, point: Point): void {
    if (!sameOrder(itemIds(current.id), current.siblings)) {
      slideBack(current);
      return;
    }
    const container = options.container.value;
    const at = along(point) + (container ? scrollOf(container) - current.scrollStart : 0);
    current.offset = at - current.start;
    const moved = axis === 'x' ? { x: at, y: point.y } : { x: point.x, y: at };
    if (options.land) {
      const { left, top, width, height } = current.rects[current.index]!;
      const landed = options.land(current, moved, axis === 'x' ? { left: left + current.offset, top, width, height } : { left, top: top + current.offset, width, height });
      current.target = landed.index;
      current.meta = landed.meta;
    } else current.target = slotAt(current.rects.filter((_rect, index) => index !== current.index), moved, axis);
    const over = current.zones.find(({ rect }) => at >= startOf(rect) && at < startOf(rect) + sizeOf(rect))?.key;
    if (over !== undefined && over !== current.zone) current.foreign = over;
    else delete current.foreign;
  }

  function onPointerMove(event: PointerEvent): void {
    const current = drag.value;
    if (!current || current.phase !== 'dragging' || event.pointerId !== current.pointerId) return;
    // the primary button went up where the page never saw it released
    if ((event.buttons & 1) === 0) {
      cancel(current);
      return;
    }
    const point = pointOf(event);
    if (!current.started) {
      if (Math.abs(along(point) - current.start) < remPx(0.25)) return;
      startDrag(current);
      if (!current.started) return;
    }
    event.preventDefault();
    pointer = point;
    follow(current, point);
    if (current.phase === 'dragging') edge.track(event);
  }

  useEventListener(options.container, 'scroll', () => {
    const current = drag.value;
    if (current?.started && current.phase === 'dragging' && pointer) follow(current, pointer);
  }, { passive: true });

  function endPointer(): void {
    pointer = undefined;
    edge.stop();
  }

  // The drag ends once the item's transform transitions settle, finished or cancelled; with none (an item scrolled out of a
  // virtual list, or a theme's transition rule over the settle class) it ends at once.
  function slideBack(current: PointerDrag): void {
    endPointer();
    current.phase = 'returning';
    current.offset = 0;
    delete current.foreign;
    void nextTick(async () => {
      const element = options.container.value?.querySelector(`[data-drag-id="${CSS.escape(current.id)}"]`);
      const running = element?.getAnimations().filter((animation) => animation instanceof CSSTransition && animation.transitionProperty === 'transform') ?? [];
      await Promise.allSettled(running.map((animation) => animation.finished));
      if (drag.value === current) drag.value = undefined;
    });
  }

  // A press that has not moved the item yet just ends.
  function cancel(current: PointerDrag): void {
    if (current.started) slideBack(current);
    else drag.value = undefined;
  }

  async function onPointerUp(event: PointerEvent): Promise<void> {
    const current = drag.value;
    if (!current || current.phase !== 'dragging' || event.pointerId !== current.pointerId) return;
    if (!current.started) {
      drag.value = undefined;
      return;
    }
    clickAfterDrag = true;
    // the release's click is dispatched in this task; one that never reaches the list must not take the next
    setTimeout(() => (clickAfterDrag = false), 0);
    endPointer();
    if (!sameOrder(itemIds(current.id), current.siblings)) {
      slideBack(current);
      return;
    }
    current.phase = 'committing';
    let saved = false;
    try {
      saved = await options.drop(current);
    } catch (error) {
      console.error('[shell] a reorder drop failed', error);
    }
    if (drag.value !== current) return;
    if (!saved) slideBack(current);
    else settleOnNextState(current);
  }

  // A published order in which nothing moved (a write that raced this one) leaves the item where it was let go, so it slides back.
  const scope = getCurrentScope();
  function settleOnNextState(current: PointerDrag): void {
    // an owner that unmounted while its write ran has nothing left to settle
    if (!scope?.active) return;
    scope.run(() => {
      const stop = watch(options.published, () => {
        stop();
        if (drag.value === current) slideBack(current);
      }, { flush: 'post' });
    });
  }

  function onPointerCancel(event: PointerEvent): void {
    const current = drag.value;
    if (current?.phase === 'dragging' && event.pointerId === current.pointerId) cancel(current);
  }

  // Escape ends a pointer drag as it does a native one, and goes no further while one runs.
  function onKeydown(event: KeyboardEvent): void {
    const current = drag.value;
    if (event.key !== 'Escape' || !current?.started || current.phase !== 'dragging') return;
    event.preventDefault();
    event.stopPropagation();
    slideBack(current);
  }

  // Also fired after each release, by when the drag is committing, and bubbled up from an item whose implicit touch capture the
  // container took over.
  function onLostPointerCapture(event: PointerEvent): void {
    const current = drag.value;
    if (current?.phase === 'dragging' && event.pointerId === current.pointerId && event.target === options.container.value) cancel(current);
  }

  useEventListener(window, 'pointermove', onPointerMove);
  useEventListener(window, 'pointerup', (event: PointerEvent) => void onPointerUp(event));
  useEventListener(window, 'pointercancel', onPointerCancel);
  useEventListener(window, 'keydown', onKeydown, { capture: true });
  useEventListener(window, 'blur', () => {
    const current = drag.value;
    if (current?.phase === 'dragging') cancel(current);
  });
  useEventListener(options.container, 'lostpointercapture', onLostPointerCapture);

  // The click that ends a drag reaches no item.
  function onClickCapture(event: MouseEvent): void {
    if (!clickAfterDrag) return;
    clickAfterDrag = false;
    event.stopPropagation();
  }

  /** The attributes of the item `id`: its drag id, and while a drag runs, where it or its sibling is drawn. */
  function itemAttrs(id: string): Record<string, unknown> {
    const current = drag.value;
    const at = current?.started ? current.siblings.indexOf(id) : -1;
    if (!current || at < 0) return { 'data-drag-id': id };
    const translate = axis === 'x' ? 'translateX' : 'translateY';
    if (at === current.index) {
      return {
        'data-drag-id': id,
        'data-dragging': current.phase === 'returning' ? undefined : 'true',
        class: current.phase === 'returning' ? options.settleClass : undefined,
        // the item follows the pointer even with reduced motion, which only drops the lift
        style: { transform: current.phase === 'returning' ? '' : `${translate}(${sign * current.offset}px)${prefersReducedMotion() ? '' : ' scale(1.02)'}` },
      };
    }
    const { slot } = options;
    if (slot.kind === 'line') return { 'data-drag-id': id };
    const { index, target, room } = current;
    // over another zone the drop is refused, so no room opens
    const shift = current.phase === 'returning' || current.foreign !== undefined ? 0 : index < target && at > index && at <= target ? -room : index > target && at >= target && at < index ? room : 0;
    return { 'data-drag-id': id, class: prefersReducedMotion() ? undefined : slot.moveClass, style: { transform: shift ? `${translate}(${sign * shift}px)` : '' } };
  }

  /** Ends the drag at once, as a published order that moved the items does. */
  function clear(): void {
    endPointer();
    drag.value = undefined;
  }

  return { drag, onPointerDown, onClickCapture, itemAttrs, clear };
}
