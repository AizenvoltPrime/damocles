import { onScopeDispose, shallowRef, type Ref } from 'vue';
import { remPx } from './useRemPx';

export interface DragAutoScrollOptions {
  /** Depth of the zone at either edge where a held drag scrolls. */
  readonly edgeRem: number;
  /** Scroll per frame with the pointer at the edge itself; less in proportion as it sits further in. */
  readonly maxStepRem: number;
}

// VS Code's list (setupDragAndDropScrollTopAnimation): a 35px zone, 14px steps, a 1 s idle stop.
export const DRAG_AUTO_SCROLL: DragAutoScrollOptions = { edgeRem: 2.1875, maxStepRem: 0.875 };
// Chromium repeats dragover while the pointer rests, so this long a silence means the drag ended without a dragleave.
const IDLE_STOP_MS = 1000;

type DragPoint = { readonly clientX: number; readonly clientY: number };

/**
 * The one edge scroller of a drag, native or pointer: scrolls `scroller` along `axis` while a drag is held near either edge.
 * A pointer drag calls `track` from every pointermove; a native one calls `onDragOver` from every dragover over the scroller.
 * Call `stop` when the drag leaves, drops or ends. While `holding`, bind the scroller's overflow along the axis hidden (on y with
 * `scrollbar-gutter: stable`, so its content keeps its width): Chromium also scrolls a native drag's scroll box from its own 20px
 * edge belt, at its own speed, but never one whose overflow is hidden. `holding` is true only in the edge zones of a native drag,
 * so the wheel and the scrollbar still work while the drag is anywhere else over it.
 */
export function useDragAutoScroll(scroller: Readonly<Ref<HTMLElement | null>>, axis: 'x' | 'y' = 'y', options: DragAutoScrollOptions = DRAG_AUTO_SCROLL) {
  // client px of the drag along the axis
  let pointer = 0;
  let frame: number | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const holding = shallowRef(false);

  // `by` is this frame's scroll toward the nearer edge in client px, negative toward the left or top, and 0 outside the zones.
  function measure(element: HTMLElement): { readonly hold: boolean; readonly by: number } {
    const overflows = axis === 'x' ? element.scrollWidth > element.clientWidth : element.scrollHeight > element.clientHeight;
    if (!overflows) return { hold: false, by: 0 };
    const rect = element.getBoundingClientRect();
    const [start, end] = axis === 'x' ? [rect.left, rect.right] : [rect.top, rect.bottom];
    const fromStart = pointer - start;
    const fromEnd = end - pointer;
    const nearer = Math.min(fromStart, fromEnd);
    const edge = remPx(options.edgeRem);
    // The hold band keeps the full edge so it always contains Chromium's belt; the scroll zone shrinks so the two never meet.
    const zone = Math.min(edge, (end - start) / 3);
    const hold = nearer < edge;
    if (nearer >= zone) return { hold, by: 0 };
    // Whole pixels: a fractional scroll position can round back to where it was, which would stall a shallow hold.
    const by = Math.ceil(remPx(options.maxStepRem) * Math.min(1, (zone - nearer) / zone));
    return { hold, by: fromStart <= fromEnd ? -by : by };
  }

  function step(): void {
    frame = undefined;
    const element = scroller.value;
    if (!element) return;
    const { by } = measure(element);
    const key = axis === 'x' ? 'scrollLeft' : 'scrollTop';
    // a right-to-left scroller's scrollLeft runs from 0 at its start on the right down to minus its end
    const sign = axis === 'x' && getComputedStyle(element).direction === 'rtl' ? -1 : 1;
    const max = Math.max(0, axis === 'x' ? element.scrollWidth - element.clientWidth : element.scrollHeight - element.clientHeight);
    const from = Math.abs(element[key]);
    const to = Math.min(max, Math.max(0, from + sign * by));
    if (to === from) return;
    element[key] = sign * to;
    // a scroll the scroller did not make (an end a fractional zoom leaves out of reach) ends the loop too
    if (Math.abs(element[key]) === from) return;
    frame = requestAnimationFrame(step);
  }

  function stop(): void {
    if (frame !== undefined) cancelAnimationFrame(frame);
    if (idle !== undefined) clearTimeout(idle);
    frame = undefined;
    idle = undefined;
    holding.value = false;
  }

  // Scrolls while the drag at `point` is in an edge zone; true where it is in the hold band.
  function follow(point: DragPoint): boolean {
    pointer = axis === 'x' ? point.clientX : point.clientY;
    const element = scroller.value;
    const { hold, by } = element ? measure(element) : { hold: false, by: 0 };
    if (by !== 0) frame ??= requestAnimationFrame(step);
    else if (frame !== undefined) {
      cancelAnimationFrame(frame);
      frame = undefined;
    }
    return hold;
  }

  /** A pointer drag is at `point`; it scrolls on while the pointer rests in an edge zone. */
  function track(point: DragPoint): void {
    follow(point);
  }

  function onDragOver(event: DragPoint): void {
    holding.value = follow(event);
    if (idle !== undefined) clearTimeout(idle);
    idle = holding.value || frame !== undefined ? setTimeout(stop, IDLE_STOP_MS) : undefined;
  }

  onScopeDispose(stop);
  return { onDragOver, track, stop, holding };
}
