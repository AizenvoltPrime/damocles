// A theme's window arrangement against the window's layout (docs/invariants.md "Desktop themes"). Pure: no electron, no files.
import type { Arrangement } from '../../../shared/themes/schema';
import { DEFAULT_DOCK_LAYOUT, MAX_PANE_SIZE, MIN_PANE_SIZE, MIN_SIDEBAR_WIDTH, type ShellDockLayout, type ShellLayout, type SidebarSectionId, type ToolId } from '../../preload/shell-channels';
import { arrangementOfDock, DEFAULT_SPLIT_SIZE, isSectionTool, SECTION_TOOLS, sumOfSplits } from '../../preload/sidebar-dock';

// Must match COLUMN_MIN_PX and ROW_MIN_PX in src/desktop/shell/layout/layout-model.ts; the shell clamps again at the root
// font and density (atRootScale).
const COLUMN_MIN_PX = 300;
const ROW_MIN_PX = 120;
// CSS px the title bar and a banner take above the grid, at the default font.
const ABOVE_GRID_PX = 80;

/**
 * The part of the window's layout a theme saves: the grid's slots, visibility and sizes, the sidebar's width and the whole
 * tools dock, and for an older Damocles, which drops `dock` as a key it does not know, the dock as the stacked sections it
 * reads (arrangementOfDock). Projects and Chats are the rail and the work column, which never fold, so they are saved
 * expanded with no size.
 */
export function arrangementOf(layout: ShellLayout): Required<Arrangement> {
  const { slots, visible, sideWidth, bottomHeight } = layout.grid;
  const { order, open, folded, splits, hidden, height } = layout.dock;
  // the sections come from the rounded dock, so dockStands finds them as it maps them
  const dock: ShellDockLayout = { order: [...order], open, folded, splits: splits.map((split) => ({ tool: split.tool, size: Math.round(split.size) })), hidden: [...hidden], height: Math.round(height) };
  const stacked = arrangementOfDock(dock);
  return {
    grid: { slots: { ...slots }, visible: { ...visible }, sideWidth: Math.round(sideWidth), bottomHeight: Math.round(bottomHeight) },
    sidebarWidth: Math.round(layout.sidebarWidth),
    sectionOrder: stacked.sectionOrder,
    sections: { projects: { collapsed: false }, chats: { collapsed: false }, ...stacked.sections },
    dock,
  };
}

/**
 * Whether an arrangement's dock still stands: an older Damocles keeps `dock`, a key it does not know, when it saves a theme,
 * whose order and tool sections it may have saved anew beside it. Its order and the tool sections it names must be the ones
 * the dock maps to (arrangementOfDock); a dock with neither beside it stands.
 */
function dockStands(dock: NonNullable<Arrangement['dock']>, arrangement: Arrangement): boolean {
  const stacked = arrangementOfDock(dock);
  const order = arrangement.sectionOrder?.filter(isSectionTool);
  if (order && order.join() !== stacked.sectionOrder.filter(isSectionTool).join()) return false;
  const sections = arrangement.sections ?? {};
  return SECTION_TOOLS.every((tool) => {
    const section = sections[tool];
    return section === undefined || (section.collapsed === stacked.sections[tool]?.collapsed && section.size === stacked.sections[tool]?.size);
  });
}

const clamp = (value: number, min: number, max: number): number => Math.round(Math.min(Math.max(value, min), Math.max(min, max)));

/** What the default-font px minimums are multiplied by: the root font (text size over 13 px) and the theme's density, as the shell's remPx does. */
export function minimumScale(textSizePx: number, density: number): number {
  return (textSizePx / 13) * density;
}

/** The arrangement's dock: its saved one whole while it stands (dockStands), else what its order and tool sections make of `dock` (dockWithSections). */
function dockWithArrangement(dock: ShellDockLayout, arrangement: Arrangement, paneMin: number, maxHeight: number): ShellDockLayout {
  const saved = arrangement.dock;
  if (!saved || !dockStands(saved, arrangement)) return dockWithSections(dock, arrangement, paneMin, maxHeight);
  return {
    order: [...saved.order],
    open: saved.open,
    folded: saved.folded,
    splits: saved.splits.map((split) => ({ tool: split.tool, size: clamp(split.size, paneMin, MAX_PANE_SIZE) })),
    hidden: [...saved.hidden],
    height: clamp(saved.height, paneMin, maxHeight),
  };
}

// The section order's tools as the tab order; Ports, which has no section, stays before the tool it preceded, else last.
function tabOrder(sectionOrder: readonly SidebarSectionId[], current: readonly ToolId[]): readonly ToolId[] {
  const tools = sectionOrder.filter(isSectionTool);
  const before = current[current.indexOf('ports') + 1];
  const order: ToolId[] = before === undefined ? [...tools, 'ports'] : tools.flatMap((tool): ToolId[] => (tool === before ? ['ports', tool] : [tool]));
  return order.every((tool, at) => tool === current[at]) ? current : order;
}

const dockKey = (dock: ShellDockLayout): string => JSON.stringify([dock.order, dock.open, dock.folded, dock.splits.map((split) => [split.tool, split.size]), dock.hidden, dock.height]);
const sameDock = (a: ShellDockLayout, b: ShellDockLayout): boolean => dockKey(a) === dockKey(b);

/**
 * What an arrangement with no dock (an older Damocles saved it) makes of `dock`, changing only what it names. Its order
 * reorders the tabs. A tool section shows its tool (expanded) or takes it out (collapsed); a tool it leaves out keeps what
 * the dock shows, and Ports, which has no section, stays open unless the theme expands a tool. The dock's open tool stays
 * open unless the theme names it, else the first shown tool in the tab order opens; the dock's splits keep their order and
 * newly shown tools split below them. A theme that expands a tool unfolds the dock; one that leaves nothing shown folds it,
 * on the first tool it gives a size, else on the open tool. A shown tool comes out of the hidden tabs. Sizes are clamped to
 * the pane minimum at `paneMin` and to `maxHeight`.
 */
function dockWithSections(dock: ShellDockLayout, arrangement: Arrangement, paneMin: number, maxHeight: number): ShellDockLayout {
  const order = arrangement.sectionOrder ? tabOrder(arrangement.sectionOrder, dock.order) : dock.order;
  const saved = arrangement.sections ?? {};
  if (!SECTION_TOOLS.some((tool) => saved[tool])) return order === dock.order ? dock : { ...dock, order };
  const named = (tool: ToolId): { readonly collapsed: boolean; readonly size?: number } | undefined => (isSectionTool(tool) ? saved[tool] : undefined);
  const expands = SECTION_TOOLS.some((tool) => saved[tool]?.collapsed === false);
  const splitOf = (tool: ToolId) => dock.splits.find((split) => split.tool === tool);
  const shows = (tool: ToolId): boolean => {
    const section = named(tool);
    if (section) return !section.collapsed;
    return tool === dock.open ? tool !== 'ports' || !expands : splitOf(tool) !== undefined;
  };
  const shown = order.filter(shows);
  const sizeOf = (tool: ToolId): number | undefined => named(tool)?.size ?? (tool === dock.open ? dock.height - sumOfSplits(dock.splits) : splitOf(tool)?.size);
  const open = named(dock.open) === undefined && shows(dock.open) ? dock.open : shown[0];
  if (open === undefined) {
    const folded = order.find((tool) => named(tool)?.size !== undefined) ?? dock.open;
    const next = { ...dock, order, open: folded, folded: true, splits: [], hidden: dock.hidden.filter((tool) => tool !== folded), height: clamp(sizeOf(folded) ?? DEFAULT_DOCK_LAYOUT.height, paneMin, maxHeight) };
    return sameDock(next, dock) ? dock : next;
  }
  const kept = dock.splits.map((split) => split.tool).filter((tool) => tool !== open && shown.includes(tool));
  const splits = [...kept, ...shown.filter((tool) => tool !== open && !kept.includes(tool))].map((tool) => ({ tool, size: clamp(sizeOf(tool) ?? DEFAULT_SPLIT_SIZE, paneMin, MAX_PANE_SIZE) }));
  const openSize = clamp(sizeOf(open) ?? DEFAULT_DOCK_LAYOUT.height, paneMin, maxHeight);
  const next: ShellDockLayout = {
    order,
    open,
    folded: expands ? false : dock.folded,
    splits,
    hidden: dock.hidden.filter((tool) => tool !== open && !splits.some((split) => split.tool === tool)),
    height: clamp(openSize + sumOfSplits(splits), paneMin, maxHeight),
  };
  return sameDock(next, dock) ? dock : next;
}

/**
 * `layout` with `arrangement` applied, its sizes clamped to a window of `room` CSS px and the minimums at `scale`
 * (minimumScale); nothing else of the layout (Search states, Source control options, the Graph) changes, the arrangement's
 * Projects and Chats sections are ignored, and no pane is left maximized.
 */
export function withArrangement(layout: ShellLayout, arrangement: Arrangement, room: { readonly width: number; readonly height: number }, scale = 1): ShellLayout {
  // the stored sidebar and pane sizes never go below their stored minimums, which the layout file's reader checks
  const [columnMin, rowMin] = [COLUMN_MIN_PX * scale, ROW_MIN_PX * scale];
  const sidebarMin = Math.max(MIN_SIDEBAR_WIDTH, MIN_SIDEBAR_WIDTH * scale);
  const paneMin = Math.min(MAX_PANE_SIZE, Math.max(MIN_PANE_SIZE, MIN_PANE_SIZE * scale));
  const sidebarWidth = clamp(arrangement.sidebarWidth ?? layout.sidebarWidth, sidebarMin, room.width - 2 * columnMin);
  const gridWidth = room.width - (layout.sidebarVisible ? sidebarWidth : 0);
  const gridHeight = room.height - ABOVE_GRID_PX * scale;
  const grid = arrangement.grid
    ? {
        slots: { ...arrangement.grid.slots },
        visible: { ...arrangement.grid.visible },
        sideWidth: clamp(arrangement.grid.sideWidth, columnMin, gridWidth - columnMin),
        bottomHeight: clamp(arrangement.grid.bottomHeight, rowMin, gridHeight - rowMin),
        maximized: null,
      }
    : { ...layout.grid, maximized: null };
  return { ...layout, sidebarWidth, grid, dock: dockWithArrangement(layout.dock, arrangement, paneMin, room.height) };
}

export interface Size {
  readonly width: number;
  readonly height: number;
}

/**
 * The room, in CSS px, an arrangement is clamped to: the window's content at its zoom; before the window exists the size its
 * saved placement opens it at; the default size only when nothing was saved.
 */
export function arrangementRoom(window: (Size & { readonly zoom: number }) | undefined, saved: Size | undefined, fallback: Size): Size {
  if (window) return { width: window.width / window.zoom, height: window.height / window.zoom };
  return saved ? { width: saved.width, height: saved.height } : { width: fallback.width, height: fallback.height };
}
