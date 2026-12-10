export type Axis = 'x' | 'y';

export interface ItemRect {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** Whether items laid along `axis` in `element` run right to left, so their order counts down the x axis. */
export const runsBackward = (element: Element, axis: Axis): boolean => axis === 'x' && getComputedStyle(element).direction === 'rtl';

/** `rect` with x negated, so a right-to-left row's items count up the axis as a left-to-right row's do. */
export const mirrored = (rect: ItemRect): ItemRect => ({ left: -(rect.left + rect.width), top: rect.top, width: rect.width, height: rect.height });

/** The order with `moved` at `toIndex`; unchanged for an id it does not hold or an index out of range. */
export function moveItem<Id extends string>(order: readonly Id[], moved: Id, toIndex: number): readonly Id[] {
  const from = order.indexOf(moved);
  if (from < 0 || !Number.isInteger(toIndex) || toIndex < 0 || toIndex >= order.length || toIndex === from) return order;
  const rest = order.filter((id) => id !== moved);
  return [...rest.slice(0, toIndex), moved, ...rest.slice(toIndex)];
}

export const sameOrder = <Id extends string>(a: readonly Id[], b: readonly Id[]): boolean => a.length === b.length && a.every((id, index) => id === b[index]);

/** The slot, 0 to rects.length, a point falls in: past every item whose half before it the point has passed (TerminalList's half rule). */
export function slotAt(rects: readonly ItemRect[], point: { readonly x: number; readonly y: number }, axis: Axis): number {
  const at = axis === 'x' ? point.x : point.y;
  return rects.filter((rect) => (axis === 'x' ? at - rect.left >= rect.width / 2 : at - rect.top >= rect.height / 2)).length;
}

/** Px along the axis where one line marks `slot` among `rects`: midway between the items either side, else at the outer edge of the one beside it. */
export function slotLine(rects: readonly ItemRect[], slot: number, axis: Axis): number {
  const start = (rect: ItemRect): number => (axis === 'x' ? rect.left : rect.top);
  const end = (rect: ItemRect): number => start(rect) + (axis === 'x' ? rect.width : rect.height);
  const before = rects[slot - 1];
  const after = rects[slot];
  if (before && after) return (end(before) + start(after)) / 2;
  return after ? start(after) : before ? end(before) : 0;
}

/** The index the item at `from` takes when dropped in `slot`; null where it stays where it is. */
export function indexForSlot(from: number, slot: number): number | null {
  const to = slot > from ? slot - 1 : slot;
  return to === from ? null : to;
}

/** The single item a change of order moved, with its new index; undefined when the change is no single move. */
export function movedItem<Id extends string>(before: readonly Id[], after: readonly Id[]): { readonly id: Id; readonly index: number } | undefined {
  if (before.length !== after.length || sameOrder(before, after)) return undefined;
  const start = before.findIndex((id, index) => id !== after[index]);
  let end = before.length - 1;
  while (before[end] === after[end]) end--;
  // a move rotates the span between the first and last difference by one place, one way or the other
  const forward = before[start] === after[end] && before.slice(start + 1, end + 1).every((id, index) => id === after[start + index]);
  if (forward) return { id: before[start]!, index: end };
  const backward = before[end] === after[start] && before.slice(start, end).every((id, index) => id === after[start + 1 + index]);
  return backward ? { id: before[end]!, index: start } : undefined;
}
