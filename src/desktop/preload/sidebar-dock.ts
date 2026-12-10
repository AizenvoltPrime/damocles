// The tools dock's pure model, used by main, the shell and theme-render. Every operation returns a new dock, or the same
// object when nothing changes.
import { DEFAULT_DOCK_LAYOUT, MAX_PANE_SIZE, MAX_SHELL_COORDINATE, MIN_PANE_SIZE, SIDEBAR_SECTIONS, TOOL_IDS, type ShellDockLayout, type ShellDockSplit, type SidebarSectionId, type ToolId } from './shell-channels';

// The tools among the stacked sections of a theme's arrangement and a version 2 layout file; Ports never was one.
export type SectionTool = Exclude<SidebarSectionId, 'projects' | 'chats'>;
export const SECTION_TOOLS: readonly SectionTool[] = SIDEBAR_SECTIONS.filter((id): id is SectionTool => id !== 'projects' && id !== 'chats');
export type LegacySections = Partial<Record<SidebarSectionId, { readonly collapsed: boolean; readonly size?: number }>>;

// A split that names no size gets this one.
export const DEFAULT_SPLIT_SIZE: number = DEFAULT_DOCK_LAYOUT.height / 2;

export const isSectionTool = (id: string): id is SectionTool => (SECTION_TOOLS as readonly string[]).includes(id);
export const sumOfSplits = (splits: readonly ShellDockSplit[]): number => splits.reduce((sum, split) => sum + split.size, 0);

export function clampPaneSize(size: number): number {
  return Math.min(Math.max(size, MIN_PANE_SIZE), MAX_PANE_SIZE);
}

const clampHeight = (height: number): number => Math.min(Math.max(height, MIN_PANE_SIZE), MAX_SHELL_COORDINATE);

/**
 * The dock the stacked sections become: their order filtered to the tools, then the tools they never named (Ports); the
 * first expanded tool opens and the others split below it. With none expanded the dock folds on the first tool that has a
 * size, else the first tool. The height is the open tool's size (at least MIN_PANE_SIZE) plus the splits'. Projects and
 * Chats are ignored.
 */
export function dockFromSections(sections: LegacySections, order: readonly SidebarSectionId[]): ShellDockLayout {
  const tools: ToolId[] = [...new Set<ToolId>([...order.filter(isSectionTool), ...TOOL_IDS])];
  const expanded = tools.filter((tool): tool is SectionTool => tool !== 'ports' && sections[tool]?.collapsed === false);
  const open = expanded[0] ?? tools.find((tool) => tool !== 'ports' && sections[tool]?.size !== undefined) ?? tools[0]!;
  const splits = expanded.slice(1).map((tool) => ({ tool, size: clampPaneSize(sections[tool]!.size ?? DEFAULT_SPLIT_SIZE) }));
  const openSize = open === 'ports' ? undefined : sections[open]?.size;
  const height = clampHeight(Math.max(MIN_PANE_SIZE, openSize ?? DEFAULT_DOCK_LAYOUT.height) + sumOfSplits(splits));
  return { order: tools, open, folded: expanded.length === 0, splits, hidden: [], height };
}

/**
 * The stacked sections a dock maps back to, for an older reader of a theme's arrangement or the layout file: Projects and
 * Chats first, then the tools in the dock's order. The open tool holds the height the splits leave, expanded unless the dock
 * is folded; the splits are expanded with their sizes while the dock is unfolded; every other tool, a hidden one included, is
 * collapsed with no size, so dockFromSections folds a folded dock on its open tool. Ports has no section.
 */
export function arrangementOfDock(dock: ShellDockLayout): { readonly sectionOrder: SidebarSectionId[]; readonly sections: Partial<Record<SectionTool, { readonly collapsed: boolean; readonly size?: number }>> } {
  const tools = dock.order.filter((tool): tool is SectionTool => tool !== 'ports');
  const sections = Object.fromEntries(tools.map((tool) => {
    if (tool === dock.open) return [tool, { collapsed: dock.folded, size: Math.max(MIN_PANE_SIZE, dock.height - sumOfSplits(dock.splits)) }];
    const split = dock.folded ? undefined : dock.splits.find((candidate) => candidate.tool === tool);
    return [tool, split ? { collapsed: false, size: split.size } : { collapsed: true }];
  }));
  return { sectionOrder: ['projects', 'chats', ...tools], sections };
}

/** Opens `tool`: it unfolds the dock, leaves the hidden tabs and the splits if it was there. */
export function openTool(dock: ShellDockLayout, tool: ToolId): ShellDockLayout {
  if (dock.open === tool && !dock.folded && !dock.hidden.includes(tool)) return dock;
  return { ...dock, open: tool, folded: false, hidden: dock.hidden.filter((id) => id !== tool), splits: dock.splits.filter((split) => split.tool !== tool) };
}

/** Unhides `tool` and opens it, as picking it from "+N" does. */
export const showTool: (dock: ShellDockLayout, tool: ToolId) => ShellDockLayout = openTool;

export function setFolded(dock: ShellDockLayout, folded: boolean): ShellDockLayout {
  return dock.folded === folded ? dock : { ...dock, folded };
}

/** A tool asking to be seen (Find in Folder, Reveal in Files, a focus): nothing when it shows already, open or split; else openTool. */
export function revealTool(dock: ShellDockLayout, tool: ToolId, available: ReadonlySet<ToolId>): ShellDockLayout {
  const shown = shownDock(dock, available);
  if (!shown.folded && (shown.open === tool || shown.splits.some((split) => split.tool === tool))) return dock;
  return openTool(dock, tool);
}

/**
 * Splits `tool` below the last pane, unhiding it and unfolding the dock; without a size it takes half of what the open pane
 * has. The height grows only as far as the open pane needs to keep MIN_PANE_SIZE. Nothing for the open tool or a split one.
 */
export function splitBelow(dock: ShellDockLayout, tool: ToolId, size?: number): ShellDockLayout {
  if (dock.open === tool || dock.splits.some((split) => split.tool === tool)) return dock;
  const splitSize = clampPaneSize(size ?? (dock.height - sumOfSplits(dock.splits)) / 2);
  const splits = [...dock.splits, { tool, size: splitSize }];
  return { ...dock, folded: false, hidden: dock.hidden.filter((id) => id !== tool), splits, height: clampHeight(Math.max(dock.height, sumOfSplits(splits) + MIN_PANE_SIZE)) };
}

/** Removes `tool`'s split; the open pane takes its room. */
export function unsplit(dock: ShellDockLayout, tool: ToolId): ShellDockLayout {
  return dock.splits.some((split) => split.tool === tool) ? { ...dock, splits: dock.splits.filter((split) => split.tool !== tool) } : dock;
}

/** Sizes a split pane, clamped by clampPaneSize; the open pane takes what changes, so the height stays. Nothing for any other tool. */
export function resizePane(dock: ShellDockLayout, tool: ToolId, size: number): ShellDockLayout {
  const next = clampPaneSize(size);
  if (!dock.splits.some((split) => split.tool === tool && split.size !== next)) return dock;
  return { ...dock, splits: dock.splits.map((split) => (split.tool === tool ? { tool, size: next } : split)) };
}

export function setDockHeight(dock: ShellDockLayout, height: number): ShellDockLayout {
  const next = clampHeight(height);
  return dock.height === next ? dock : { ...dock, height: next };
}

/**
 * Hides `tool`'s tab and drops its split; hiding the open tool opens the next visible tool after it in the order (else the
 * one before), keeping the fold. Nothing when it would leave no tab, or only Ports, unhidden.
 */
export function hideTool(dock: ShellDockLayout, tool: ToolId, available: ReadonlySet<ToolId>): ShellDockLayout {
  if (dock.hidden.includes(tool)) return dock;
  const hidden = [...dock.hidden, tool];
  if (TOOL_IDS.every((id) => id === 'ports' || hidden.includes(id))) return dock;
  const splits = dock.splits.filter((split) => split.tool !== tool);
  if (dock.open !== tool) return { ...dock, hidden, splits };
  const candidates = visibleTools({ ...dock, hidden }, available);
  const at = dock.order.indexOf(tool);
  const open = candidates.find((id) => dock.order.indexOf(id) > at) ?? candidates.at(-1);
  if (open === undefined) throw new Error('The tools dock has no visible tool');
  return { ...dock, open, hidden, splits: splits.filter((split) => split.tool !== open) };
}

/** Moves `tool` to `toIndex` in the whole order, hidden and unavailable tools included; nothing for an index outside it. */
export function moveTool(dock: ShellDockLayout, tool: ToolId, toIndex: number): ShellDockLayout {
  const from = dock.order.indexOf(tool);
  if (!Number.isInteger(toIndex) || toIndex < 0 || toIndex >= dock.order.length || from === toIndex) return dock;
  const order = dock.order.filter((id) => id !== tool);
  order.splice(toIndex, 0, tool);
  return { ...dock, order };
}

export function resetOrder(dock: ShellDockLayout): ShellDockLayout {
  return dock.order.every((id, index) => id === TOOL_IDS[index]) ? dock : { ...dock, order: TOOL_IDS };
}

/** The tabs the strip shows: the order without the hidden and the unavailable tools. */
export function visibleTools(dock: ShellDockLayout, available: ReadonlySet<ToolId>): ToolId[] {
  return dock.order.filter((tool) => available.has(tool) && !dock.hidden.includes(tool));
}

/**
 * What the dock shows for the tools `available` to the selected project, derived and never stored: an open tool that is not
 * visible (Ports on a local project) gives way to the first visible tool, and splits that are not visible drop out.
 */
export function shownDock(dock: ShellDockLayout, available: ReadonlySet<ToolId>): { readonly open: ToolId; readonly splits: readonly ShellDockSplit[]; readonly folded: boolean } {
  const visible = visibleTools(dock, available);
  const open = visible.includes(dock.open) ? dock.open : visible[0];
  if (open === undefined) throw new Error('The tools dock has no visible tool');
  return { open, splits: dock.splits.filter((split) => split.tool !== open && visible.includes(split.tool)), folded: dock.folded };
}
