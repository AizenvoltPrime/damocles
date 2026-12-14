import { spacedRemPx } from '@/composables/useRemPx';
import { MAX_PANE_SIZE, MIN_PANE_SIZE, type ShellLayoutScope, type ShellState } from '../preload/shell-channels';

// rem of a grid sash track; the reference's 5px at the default font.
export const GRID_SASH_REM = 0.3125;
// rem of a tool pane's header row.
export const SECTION_HEADER_REM = 1.875;
// rem: a row sash's hit area, which overlaps each neighbouring pane by ROW_SASH_OVERLAP_REM.
export const ROW_SASH_REM = 0.3125;
export const ROW_SASH_OVERLAP_REM = 0.125;
// rem of the tools dock's tab strip.
export const DOCK_TABS_REM = 2.125;
// rem the work column's chat list and dock take besides their bodies: the dock's tab strip; each shown pane adds a header.
export const SIDEBAR_CHROME_REM = DOCK_TABS_REM;
// rem a sash moves per arrow key.
export const SASH_KEY_STEP_REM = 0.625;

/**
 * A px size given at the default font (1rem = 16px) and density, such as main's layout minimums, in px at the current root
 * font and the theme's density; main's minimumScale (main/themes/arrangement.ts) scales them the same way.
 */
export function atRootScale(px: number): number {
  return spacedRemPx(px / 16);
}

/**
 * A minimum of a size main stores (MIN_SIDEBAR_WIDTH, MIN_SECTION_SIZE, MIN_PANE_SIZE) at the root font and density, never below the stored
 * one: main's layout reader refuses a smaller size, dropping the whole report. withArrangement floors it the same way.
 */
export function storedMinimum(px: number): number {
  return Math.max(px, atRootScale(px));
}

/** A dock pane body's bounds at the root font and density, never outside what main stores (MIN_PANE_SIZE to MAX_PANE_SIZE). */
export function paneBounds(): { readonly min: number; readonly max: number } {
  const min = storedMinimum(MIN_PANE_SIZE);
  return { min, max: Math.max(min, Math.min(MAX_PANE_SIZE, atRootScale(MAX_PANE_SIZE))) };
}

/** The chat a layout report is made under; null while no chat is selected. Read when the report is made, never later. */
export function layoutScope(selected: ShellState['selected']): ShellLayoutScope | null {
  return selected.projectKey && selected.chatId ? { projectKey: selected.projectKey, chatId: selected.chatId } : null;
}
