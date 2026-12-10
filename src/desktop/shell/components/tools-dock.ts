import type { Component, InjectionKey } from 'vue';
import { Files, FolderGit2, GitCommitHorizontal, GitCompare, Radio, Search } from 'lucide-vue-next';
import type { OverlayMenuItem } from '../../preload/overlay-channels';
import type { ToolId } from '../../preload/shell-channels';

export const TOOL_ICONS: Readonly<Record<ToolId, Component>> = {
  files: Files,
  scm: GitCompare,
  graph: GitCommitHorizontal,
  repos: FolderGit2,
  search: Search,
  ports: Radio,
};

/** A count a tool shows on its tab and split title, with the words a screen reader hears for it ("12 changes"). */
export interface ToolCount {
  readonly value: number;
  readonly label: string;
}

/** A split pane's sash: `value` is the pane's body in CSS px, as the WAI-ARIA window splitter's value. */
export interface PaneSash {
  readonly value: number;
  readonly min: number;
  readonly max: number;
  readonly disabled: boolean;
}

/** Where the dock shows a tool's pane: the open one fills what the splits leave; a split has its body size and sash. */
export type PanePlacement =
  | { readonly kind: 'open'; readonly order: number }
  | { readonly kind: 'split'; readonly order: number; readonly size: number; readonly sash: PaneSash };

/** The tools dock as its panes see it, provided by ToolsDock to the panes in its slot. */
export interface ToolsDockPanes {
  // undefined while the pane is not shown
  placement(tool: ToolId): PanePlacement | undefined;
  paneId(tool: ToolId): string;
  // the id of the tool's tab, which labels its pane while that pane is the open one, the tab panel
  tabId(tool: ToolId): string;
  // focuses the tool's tab, else the open one while the tool's tab is in "+N" or hidden, moving the roving tab stop with it
  focusTab(tool: ToolId): void;
  // focuses the first tab stop after the tool's pane in the order on screen, as Tab past the pane's last stop goes
  focusAfter(tool: ToolId): void;
  // the count its tab shows; undefined for none
  setCount(tool: ToolId, count: ToolCount | undefined): void;
  openSplitMenu(anchor: { x: number; y: number; width: number; height: number }): Promise<void>;
  // an overlay menu; the picked item's id, undefined when dismissed
  openMenu(request: { label: string; anchor: { x: number; y: number; width: number; height: number }; items: OverlayMenuItem[] }): Promise<string | undefined>;
  unsplit(tool: ToolId): void;
  startPaneResize(tool: ToolId): void;
  resizePane(tool: ToolId, size: number): void;
  commitPaneResize(): void;
}

export const TOOLS_DOCK: InjectionKey<ToolsDockPanes> = Symbol('tools-dock');

/** The strip's tabs and the room for them, in CSS px; `room` is the strip's with no "+N" beside it. */
export interface TabFit {
  // the visible tools in strip order
  readonly tools: readonly ToolId[];
  readonly widths: ReadonlyMap<ToolId, number>;
  // between two tabs
  readonly gap: number;
  readonly room: number;
  // "+N"'s width and the gap before it
  readonly moreRoom: number;
  readonly hiddenCount: number;
  readonly open: ToolId;
}

/**
 * The tabs that go into "+N": none while every tab fits the whole room and no tool is hidden; else, with the room of "+N"
 * taken, tabs from the end until the rest fit, never the open one, which always keeps its place on the strip.
 */
export function overflowTools({ tools, widths, gap, room, moreRoom, hiddenCount, open }: TabFit): ToolId[] {
  let needed = tools.reduce((sum, tool) => sum + (widths.get(tool) ?? 0), 0) + gap * Math.max(tools.length - 1, 0);
  if (hiddenCount === 0 && needed <= room) return [];
  const left = room - moreRoom;
  const out: ToolId[] = [];
  for (let at = tools.length - 1; at >= 0 && needed > left; at--) {
    const tool = tools[at]!;
    if (tool === open) continue;
    needed -= (widths.get(tool) ?? 0) + gap;
    out.unshift(tool);
  }
  return out;
}
