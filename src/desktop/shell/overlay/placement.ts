import { remPx } from '@/composables/useRemPx';
import type { CommitFlyoutAnchor, OverlayRect } from '../../preload/overlay-channels';

// rem kept between a popup and the viewport edge.
const EDGE_REM = 0.5;

/**
 * Top-left of a popup of the given size: below the anchor, or above it when it would overflow the bottom,
 * then clamped into the viewport. A point anchor (zero size) places the popup at the pointer.
 */
export function placePopup(anchor: OverlayRect, size: { width: number; height: number }, viewport: { width: number; height: number }): { left: number; top: number } {
  const edge = remPx(EDGE_REM);
  const below = anchor.y + anchor.height;
  const fitsBelow = below + size.height <= viewport.height - edge;
  const top = fitsBelow ? below : anchor.y - size.height;
  return {
    left: Math.max(edge, Math.min(anchor.x, viewport.width - size.width - edge)),
    top: Math.max(edge, Math.min(top, viewport.height - size.height - edge)),
  };
}

// rem between a panel and the chip it hangs from.
const PANEL_GAP_REM = 0.375;

/**
 * A panel of the given width hung from its anchor: below it, or above it when there is more room there, its height capped to
 * that room so it scrolls rather than leave the viewport; its start (or with align 'end' its end) lined up with the anchor's,
 * clamped into the viewport.
 */
export function placePanel(anchor: OverlayRect, width: number, viewport: { width: number; height: number }, align: 'start' | 'end' = 'start'): { left: number; maxHeight: number } & ({ top: number } | { bottom: number }) {
  const edge = remPx(EDGE_REM);
  const gap = remPx(PANEL_GAP_REM);
  const start = align === 'end' ? anchor.x + anchor.width - width : anchor.x;
  const left = Math.max(edge, Math.min(start, viewport.width - width - edge));
  const below = anchor.y + anchor.height + gap;
  // a zoomed, short viewport leaves no room, and CSS drops a negative max-height
  const roomBelow = Math.max(0, viewport.height - below - edge);
  const roomAbove = Math.max(0, anchor.y - gap - edge);
  if (roomBelow >= roomAbove) return { left, top: below, maxHeight: roomBelow };
  return { left, bottom: viewport.height - anchor.y + gap, maxHeight: roomAbove };
}

// rem: the room beside the sidebar a flyout needs to sit there, its widest, the room it leaves at the window's end beside
// the sidebar, how far above its row it starts, and the least height of a card over the sidebar, about its header and its
// actions (design D32, D33).
const FLYOUT_BESIDE_REM = 24;
const FLYOUT_WIDTH_REM = 30;
const FLYOUT_END_REM = 1.5;
const FLYOUT_LIFT_REM = 0.75;
const FLYOUT_OVER_MIN_REM = 7;

export interface FlyoutFrame {
  readonly side: 'beside' | 'over';
  readonly x: number;
  readonly width: number;
  // the tallest the card may be, its body scrolling past it: beside the sidebar the window below the title bar, over it the
  // room above the tools dock, each less the edge
  readonly maxHeight: number;
}

/**
 * A commit flyout's side, left edge, width and height cap: beside the sidebar when the window has 24rem beside it, else over
 * the sidebar inset by the edge on each side, above the tools dock so it never covers the history (Floating UI's size
 * middleware). Shell CSS px in whole pixels; main sizes the view up from them (panelBounds).
 */
export function flyoutFrame(anchor: CommitFlyoutAnchor): FlyoutFrame {
  const edge = remPx(EDGE_REM);
  const top = Math.ceil(anchor.top);
  const sidebarEnd = anchor.sidebar.x + anchor.sidebar.width;
  const room = anchor.viewport.width - sidebarEnd;
  const windowHeight = Math.max(0, Math.floor(anchor.viewport.height - top - edge));
  if (room >= remPx(FLYOUT_BESIDE_REM)) {
    return { side: 'beside', x: Math.round(sidebarEnd + edge), width: Math.floor(Math.min(remPx(FLYOUT_WIDTH_REM), room - remPx(FLYOUT_END_REM))), maxHeight: windowHeight };
  }
  const aboveDock = Math.floor(anchor.dock.y - top - edge);
  const maxHeight = Math.min(windowHeight, Math.max(Math.ceil(remPx(FLYOUT_OVER_MIN_REM)), aboveDock));
  return { side: 'over', x: Math.round(anchor.sidebar.x + edge), width: Math.max(0, Math.floor(anchor.sidebar.width - 2 * edge)), maxHeight };
}

/**
 * The commit flyout's rect for a card `height` tall (its content's height, capped here): beside the sidebar level with the
 * row, or over the sidebar just above the dock, then kept between the title bar and the window's bottom edge.
 */
export function placeFlyout(anchor: CommitFlyoutAnchor, height: number): { x: number; y: number; width: number; height: number; side: 'beside' | 'over' } {
  const edge = remPx(EDGE_REM);
  const frame = flyoutFrame(anchor);
  const capped = Math.max(0, Math.min(Math.ceil(height), frame.maxHeight));
  const wanted = frame.side === 'beside' ? anchor.row.y - remPx(FLYOUT_LIFT_REM) : anchor.dock.y - capped - edge;
  const lowest = Math.floor(anchor.viewport.height - capped - edge);
  const y = Math.max(Math.ceil(anchor.top), Math.min(Math.round(wanted), lowest));
  return { x: frame.x, y, width: frame.width, height: capped, side: frame.side };
}
