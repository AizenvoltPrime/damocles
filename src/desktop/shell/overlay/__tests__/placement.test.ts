// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import type { CommitFlyoutAnchor } from '../../../preload/overlay-channels';
import { flyoutFrame, placeFlyout } from '../placement';

// Shell CSS px at a 16px rem; the title bar ends at 36.
function anchor(viewport: { width: number; height: number }, sidebarWidth: number, rowY: number, dockY: number, top = 36): CommitFlyoutAnchor {
  return {
    sidebar: { x: 0, y: top, width: sidebarWidth, height: viewport.height - top },
    row: { x: 8, y: rowY, width: sidebarWidth - 16, height: 26 },
    dock: { x: 0, y: dockY, width: sidebarWidth, height: viewport.height - dockY },
    top,
    viewport,
  };
}

// The window's minimum size (window-layout-store.ts MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT).
const MIN_WINDOW = { width: 900, height: 600 };

describe('placeFlyout', () => {
  it('sits beside the sidebar level with the row, at most 30rem wide', () => {
    const at = anchor({ width: 1280, height: 820 }, 320, 400, 300);
    expect(placeFlyout(at, 300)).toEqual({ x: 328, y: 388, width: 480, height: 300, side: 'beside' });
  });

  it('moves up from a row near the bottom so the card ends above the window edge', () => {
    const at = anchor({ width: 1280, height: 820 }, 320, 780, 300);
    expect(placeFlyout(at, 300)).toMatchObject({ y: 512, height: 300 });
  });

  it('never starts above the title bar', () => {
    expect(placeFlyout(anchor({ width: 1280, height: 820 }, 320, 20, 0), 300)).toMatchObject({ y: 36 });
    expect(placeFlyout(anchor({ width: 1280, height: 820 }, 320, 20, 0, 35.5), 300)).toMatchObject({ y: 36 });
  });

  it('caps a tall card below the title bar, so it never runs past the window', () => {
    const at = anchor({ width: 1280, height: 820 }, 320, 400, 300);
    expect(flyoutFrame(at).maxHeight).toBe(776);
    expect(placeFlyout(at, 2000)).toEqual({ x: 328, y: 36, width: 480, height: 776, side: 'beside' });
  });

  it('stays beside at exactly 24rem of room, narrowed to leave 1.5rem at the window end', () => {
    expect(placeFlyout(anchor({ width: 704, height: 820 }, 320, 400, 300), 200)).toMatchObject({ side: 'beside', x: 328, width: 360 });
  });

  it('fits beside the sidebar in the smallest window', () => {
    const placed = placeFlyout(anchor(MIN_WINDOW, 320, 500, 300), 700);
    expect(placed).toEqual({ x: 328, y: 36, width: 480, height: 556, side: 'beside' });
    expect(placed.x + placed.width).toBeLessThanOrEqual(MIN_WINDOW.width - 8);
    expect(placed.y + placed.height).toBeLessThanOrEqual(MIN_WINDOW.height - 8);
  });

  it('goes over the sidebar, above the dock, when less than 24rem is left beside it', () => {
    const at = anchor(MIN_WINDOW, 560, 200, 360);
    expect(placeFlyout(at, 200)).toEqual({ x: 8, y: 152, width: 544, height: 200, side: 'over' });
  });

  it('caps an over card at the room above the dock, so its body scrolls rather than run over the history', () => {
    const at = anchor(MIN_WINDOW, 560, 400, 360);
    expect(flyoutFrame(at).maxHeight).toBe(316);
    expect(placeFlyout(at, 500)).toEqual({ x: 8, y: 36, width: 544, height: 316, side: 'over' });
  });

  it('never covers the focused row in the dock when it goes over the sidebar', () => {
    for (const rowY of [360, 372, 500, 548]) {
      const at = anchor(MIN_WINDOW, 560, rowY, 360);
      const placed = placeFlyout(at, 2000);
      expect(placed.y + placed.height, `row at ${rowY}`).toBeLessThanOrEqual(at.row.y);
    }
  });

  it('keeps an over card at least 7rem tall when the dock leaves less room above it', () => {
    const at = anchor(MIN_WINDOW, 560, 500, 120);
    expect(flyoutFrame(at).maxHeight).toBe(112);
    expect(placeFlyout(at, 500)).toMatchObject({ y: 36, height: 112, side: 'over' });
  });

  it('fits a zoomed, short window: the smallest window at 200% is 450 by 300 shell px', () => {
    const viewport = { width: 450, height: 300 };
    const placed = placeFlyout(anchor(viewport, 240, 150, 120), 600);
    expect(placed).toEqual({ x: 8, y: 36, width: 224, height: 112, side: 'over' });
    expect(placed.y + placed.height).toBeLessThanOrEqual(viewport.height - 8);
  });

  it('gives no negative height when the title bar leaves no room', () => {
    expect(flyoutFrame(anchor({ width: 900, height: 40 }, 320, 36, 36)).maxHeight).toBe(0);
    expect(placeFlyout(anchor({ width: 900, height: 40 }, 320, 36, 36), 300).height).toBe(0);
  });
});
