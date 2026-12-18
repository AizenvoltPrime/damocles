import { afterEach, describe, expect, it, vi } from 'vitest';
import { indexForSlot, layoutBox, mirrored, moveItem, movedItem, sameOrder, slotAt } from '../reorder';

describe('moving an item', () => {
  it('moves an item to an index, refusing an index out of range, a fraction and an item it does not hold', () => {
    expect(moveItem(['a', 'b', 'c', 'd'], 'a', 2)).toEqual(['b', 'c', 'a', 'd']);
    expect(moveItem(['a', 'b', 'c', 'd'], 'd', 0)).toEqual(['d', 'a', 'b', 'c']);
    const order = ['a', 'b', 'c'];
    for (const index of [-1, 3, 1.5, Number.NaN]) expect(moveItem(order, 'a', index)).toBe(order);
    expect(moveItem(order, 'b', 1)).toBe(order);
    expect(moveItem(order, 'z', 0)).toBe(order);
  });

  it('tells two orders of the same items in the same places from any other', () => {
    expect(sameOrder(['a', 'b'], ['a', 'b'])).toBe(true);
    expect(sameOrder(['a', 'b'], ['b', 'a'])).toBe(false);
    expect(sameOrder(['a', 'b'], ['a', 'b', 'c'])).toBe(false);
  });
});

describe('the slot under the pointer', () => {
  // three 100px tabs side by side from x 10, and the same as rows from y 10
  const across = [0, 1, 2].map((index) => ({ left: 10 + index * 100, top: 0, width: 100, height: 20 }));
  const down = [0, 1, 2].map((index) => ({ left: 0, top: 10 + index * 100, width: 20, height: 100 }));

  it('is before an item over its first half and after it from its middle on, as a terminal row takes a drop', () => {
    expect([0, 59, 60, 159, 160, 260, 400].map((x) => slotAt(across, { x, y: 5 }, 'x'))).toEqual([0, 0, 1, 1, 2, 3, 3]);
    expect([0, 59, 60, 159, 160, 260, 400].map((y) => slotAt(down, { x: 400, y }, 'y'))).toEqual([0, 0, 1, 1, 2, 3, 3]);
    expect(slotAt([], { x: 5, y: 5 }, 'x')).toBe(0);
  });

  it('counts a right-to-left row\'s slots from its right edge once its rects and the point are mirrored', () => {
    // the same tabs laid out from x 310 leftward: the first spans 210 to 310
    const backward = [0, 1, 2].map((index) => mirrored({ left: 210 - index * 100, top: 0, width: 100, height: 20 }));
    expect(backward[0]).toEqual({ left: -310, top: 0, width: 100, height: 20 });
    expect([320, 261, 260, 161, 160, 60, -100].map((x) => slotAt(backward, { x: -x, y: 5 }, 'x'))).toEqual([0, 0, 1, 1, 2, 3, 3]);
  });

  it('gives the index a slot moves an item to, and none for the slots on either side of where it is', () => {
    expect(indexForSlot(1, 0)).toBe(0);
    expect(indexForSlot(1, 1)).toBeNull();
    expect(indexForSlot(1, 2)).toBeNull();
    expect(indexForSlot(1, 3)).toBe(2);
    expect(indexForSlot(0, 3)).toBe(2);
  });
});

describe('the item a published order moved', () => {
  it('names the one item that moved and where it went, either way and to either end', () => {
    expect(movedItem(['a', 'b', 'c', 'd'], ['b', 'c', 'a', 'd'])).toEqual({ id: 'a', index: 2 });
    expect(movedItem(['a', 'b', 'c', 'd'], ['a', 'd', 'b', 'c'])).toEqual({ id: 'd', index: 1 });
    expect(movedItem(['a', 'b'], ['b', 'a'])).toEqual({ id: 'a', index: 1 });
    expect(movedItem(['a', 'b', 'c'], ['c', 'a', 'b'])).toEqual({ id: 'c', index: 0 });
  });

  it('names none for no change, a change of items, or more than one move', () => {
    expect(movedItem(['a', 'b'], ['a', 'b'])).toBeUndefined();
    expect(movedItem(['a', 'b'], ['a', 'b', 'c'])).toBeUndefined();
    expect(movedItem(['a', 'b', 'c', 'd'], ['b', 'a', 'd', 'c'])).toBeUndefined();
    expect(movedItem(['a', 'b', 'c', 'd'], ['d', 'c', 'b', 'a'])).toBeUndefined();
  });
});

describe('an item\'s layout box', () => {
  afterEach(() => vi.unstubAllGlobals());

  // Chromium's computed transform is the matrix of the moment, a transition's in-flight value included
  const drawnAs = (transform: string, rect: { left: number; top: number; width: number; height: number }): Element => {
    vi.stubGlobal('getComputedStyle', () => ({ transform }));
    return { getBoundingClientRect: () => rect } as unknown as Element;
  };

  it('takes the drawn rect less its translation and its scale about the center, to the fraction of a px', () => {
    expect(layoutBox(drawnAs('none', { left: 10.25, top: 4, width: 109.6, height: 30 }))).toEqual({ left: 10.25, top: 4, width: 109.6, height: 30 });
    expect(layoutBox(drawnAs('matrix(1, 0, 0, 1, -42.5, 0)', { left: 57.5, top: 0, width: 100, height: 30 }))).toEqual({ left: 100, top: 0, width: 100, height: 30 });
    // d-pop's translateY(-4px) scale(.97) about the center
    const popped = layoutBox(drawnAs('matrix(0.97, 0, 0, 0.97, 0, -4)', { left: 1.5, top: -3.55, width: 97, height: 29.1 }));
    expect([popped.left, popped.top, popped.width, popped.height].map((value) => Math.round(value * 1000) / 1000 + 0)).toEqual([0, 0, 100, 30]);
    expect(layoutBox(drawnAs('matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 26, 0, 1)', { left: 0, top: 30, width: 200, height: 26 }))).toEqual({ left: 0, top: 4, width: 200, height: 26 });
  });
});
