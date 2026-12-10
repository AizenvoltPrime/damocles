import { describe, expect, it } from 'vitest';
import { fitActions } from '../action-fit';

// 22px buttons 1px apart, as a chat row's
const BUTTONS = [22, 22, 22, 22];

describe('fitActions', () => {
  it('shows every action with no More while their widths and gaps fit', () => {
    expect(fitActions(BUTTONS, { room: 91, gap: 1, more: 22 })).toEqual({ shown: 4, more: false });
  });

  it('folds from the end, keeping room for More, only as far as the room requires', () => {
    expect(fitActions(BUTTONS, { room: 90, gap: 1, more: 22 })).toEqual({ shown: 2, more: true });
    expect(fitActions(BUTTONS, { room: 67, gap: 1, more: 22 })).toEqual({ shown: 1, more: true });
    expect(fitActions(BUTTONS, { room: 44, gap: 1, more: 22 })).toEqual({ shown: 0, more: true });
  });

  it('sums each action\'s own width rather than counting every action as wide as the widest', () => {
    expect(fitActions([22, 60, 22, 22], { room: 144, gap: 6, more: 22 })).toEqual({ shown: 4, more: false });
    expect(fitActions([22, 60, 22, 22], { room: 143, gap: 6, more: 22 })).toEqual({ shown: 2, more: true });
    expect(fitActions([22, 22, 22, 60], { room: 116, gap: 6, more: 22 })).toEqual({ shown: 3, more: true });
  });

  it('shows nothing when not even More fits', () => {
    expect(fitActions(BUTTONS, { room: 21, gap: 1, more: 22 })).toEqual({ shown: 0, more: false });
  });

  it('counts a More that always shows in every fit', () => {
    expect(fitActions(BUTTONS, { room: 114, gap: 1, more: 22, moreAlways: true })).toEqual({ shown: 4, more: true });
    expect(fitActions(BUTTONS, { room: 113, gap: 1, more: 22, moreAlways: true })).toEqual({ shown: 3, more: true });
  });

  it('takes half a pixel of slack for a subpixel room', () => {
    expect(fitActions(BUTTONS, { room: 90.6, gap: 1, more: 22 })).toEqual({ shown: 4, more: false });
  });
});
