/** The parts of the work column that may fill the height the others leave. */
export type SidebarPart = 'chats' | 'dock';

const FILLER_PRECEDENCE: readonly SidebarPart[] = ['chats', 'dock'];

/** The part that fills the height the others leave: Chats while it is open, else the unfolded tools dock; undefined while both are closed. */
export function fillerOf(closed: Readonly<Record<SidebarPart, boolean>>): SidebarPart | undefined {
  return FILLER_PRECEDENCE.find((part) => !closed[part]);
}

// VS Code's SplitView (`splitview.ts`): the open items that keep a size of their own (`fixed`, top to bottom) share `room`,
// the height left once the filler keeps its minimum. An item outside `fixed` keeps its stored size, so a closed one reopens at it.

/** The most `name` may take: everything the others in `fixed` can give, each keeping its minimum. */
export function largestSection<K extends string>(fixed: readonly K[], room: number, min: Readonly<Record<K, number>>, name: K): number {
  return Math.max(min[name], room - fixed.reduce((sum, each) => (each === name ? sum : sum + min[each]), 0));
}

/**
 * Fits the stored sizes to the room, as `SplitView.layout` does with its saved proportions: sizes that fit stay, and sizes
 * that do not shrink in proportion, none below its minimum.
 */
export function fitSections<K extends string>(stored: Readonly<Record<K, number>>, fixed: readonly NoInfer<K>[], room: number, min: Readonly<Record<NoInfer<K>, number>>): Record<K, number> {
  const sizes: Record<K, number> = { ...stored };
  for (const name of fixed) sizes[name] = Math.max(stored[name], min[name]);
  if (fixed.reduce((sum, name) => sum + sizes[name], 0) <= room) return sizes;
  let scaled = [...fixed];
  let budget = room;
  while (scaled.length > 0) {
    const total = scaled.reduce((sum, name) => sum + sizes[name], 0);
    const pinned = scaled.filter((name) => (sizes[name] * budget) / total < min[name]);
    if (pinned.length === 0) {
      for (const name of scaled) sizes[name] = Math.max(min[name], Math.floor((sizes[name] * budget) / total));
      break;
    }
    for (const name of pinned) {
      sizes[name] = min[name];
      budget -= min[name];
    }
    scaled = scaled.filter((name) => !pinned.includes(name));
  }
  return sizes;
}

/**
 * The sizes after the user opens `changed` at `size`, as `SplitView.onViewChange` does: `changed` keeps its size, and
 * the others give up what no longer fits from the bottom up, each down to its minimum.
 */
export function yieldTo<K extends string>(
  current: Readonly<Record<K, number>>,
  fixed: readonly NoInfer<K>[],
  room: number,
  min: Readonly<Record<NoInfer<K>, number>>,
  changed: NoInfer<K>,
  size: number,
): Record<K, number> {
  const sizes: Record<K, number> = { ...current };
  for (const name of fixed) sizes[name] = Math.max(current[name], min[name]);
  sizes[changed] = Math.min(Math.max(size, min[changed]), largestSection(fixed, room, min, changed));
  let deficit = fixed.reduce((sum, name) => sum + sizes[name], 0) - room;
  for (const name of [...fixed].reverse()) {
    if (deficit <= 0) break;
    if (name === changed) continue;
    const given = Math.min(deficit, sizes[name] - min[name]);
    sizes[name] -= given;
    deficit -= given;
  }
  return sizes;
}

/** An item as `SplitView` sees it, top to bottom: its body's size and limits. A closed one is 0 at 0 to 0. */
export interface SplitItem {
  readonly size: number;
  readonly min: number;
  readonly max: number;
}

export const SIDEBAR_PARTS: readonly SidebarPart[] = ['chats', 'dock'];
export type SizedPart = Exclude<SidebarPart, 'chats'>;
const SIZED_PARTS: readonly SizedPart[] = ['dock'];

export interface SidebarColumnInput {
  // CSS px of the chat list and the dock together, and of the dock's tab strip and pane headers
  readonly height: number;
  readonly chrome: number;
  readonly closed: Readonly<Record<SidebarPart, boolean>>;
  // the stored dock height (its pane bodies)
  readonly stored: Readonly<Record<SizedPart, number>>;
  readonly min: Readonly<Record<SidebarPart, number>>;
}

export interface SidebarColumn {
  readonly filler: SidebarPart | undefined;
  // the open parts that keep a size of their own, and the room they share
  readonly fixed: readonly SizedPart[];
  readonly room: number;
  // the sizes to store: fitted for a fixed part, else the stored one
  readonly sizes: Readonly<Record<SizedPart, number>>;
  // every part's body in SIDEBAR_PARTS' order, the filler's being what the others leave
  readonly items: readonly SplitItem[];
}

/** Chats over the tools dock: the filler keeps at least its minimum, the other fits in what is left. */
export function sidebarColumn({ height, chrome, closed, stored, min }: SidebarColumnInput): SidebarColumn {
  const filler = fillerOf(closed);
  const fillerMin = filler === undefined ? 0 : min[filler];
  const room = height - chrome - fillerMin;
  const fixed = SIZED_PARTS.filter((part) => !closed[part] && filler !== part);
  const sizes = fitSections(stored, fixed, room, min);
  const fillerSize = Math.max(fillerMin, room + fillerMin - fixed.reduce((sum, part) => sum + sizes[part], 0));
  const items = SIDEBAR_PARTS.map((part): SplitItem => {
    if (closed[part]) return { size: 0, min: 0, max: 0 };
    return { size: part === filler ? fillerSize : sizes[part as SizedPart], min: min[part], max: Number.POSITIVE_INFINITY };
  });
  return { filler, fixed, room, sizes, items };
}

const total = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0);

/**
 * How far the sash below `items[index]` may move up (min, <= 0) and down (max, >= 0), as `SplitView.resize` bounds its delta:
 * the items above must take what the items below give, looking past closed ones. Both 0 is `updateSashEnablement`'s
 * disabled sash, min 0 its AtMinimum and max 0 its AtMaximum.
 */
export function sashRange(items: readonly SplitItem[], index: number): { min: number; max: number } {
  const up = items.slice(0, index + 1);
  const down = items.slice(index + 1);
  return {
    min: Math.max(total(up.map((item) => item.min - item.size)), total(down.map((item) => item.size - item.max))),
    max: Math.min(total(down.map((item) => item.size - item.min)), total(up.map((item) => item.max - item.size))),
  };
}

/**
 * The sizes after the sash below `items[index]` moves `delta` px down, as `SplitView.resize` (no priorities or snapping) moves
 * them: the items above take the change nearest first and the items below give it nearest first, each within its limits.
 */
export function moveSash(items: readonly SplitItem[], index: number, delta: number): number[] {
  const range = sashRange(items, index);
  const moved = Math.min(Math.max(delta, range.min), range.max);
  const sizes = items.map((item) => item.size);
  const fit = (item: SplitItem, size: number): number => Math.min(Math.max(size, item.min), item.max);
  for (let i = index, deltaUp = moved; i >= 0; i--) {
    const size = fit(items[i]!, sizes[i]! + deltaUp);
    deltaUp -= size - sizes[i]!;
    sizes[i] = size;
  }
  for (let i = index + 1, deltaDown = moved; i < items.length; i++) {
    const size = fit(items[i]!, sizes[i]! - deltaDown);
    deltaDown += size - sizes[i]!;
    sizes[i] = size;
  }
  return sizes;
}
