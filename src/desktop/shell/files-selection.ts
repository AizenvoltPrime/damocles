/**
 * The Files tree's selected rows by relative path, and the anchor a Shift range starts from (VS Code's list selection): the row
 * last clicked or moved to without Shift, or toggled.
 */
export interface FilesSelection {
  readonly paths: ReadonlySet<string>;
  readonly anchor: string | null;
}

export const NO_SELECTION: FilesSelection = { paths: new Set(), anchor: null };

export function selectOnly(path: string): FilesSelection {
  return { paths: new Set([path]), anchor: path };
}

export function toggleSelected(selection: FilesSelection, path: string): FilesSelection {
  const paths = new Set(selection.paths);
  if (!paths.delete(path)) paths.add(path);
  return { paths, anchor: path };
}

export function withAnchor(selection: FilesSelection, anchor: string): FilesSelection {
  return selection.anchor === anchor ? selection : { paths: selection.paths, anchor };
}

/**
 * VS Code's changeSelection (listWidget.ts): the contiguous run of selected rows holding the anchor becomes anchor..target,
 * and every other selected row stays. `order` is the shown rows in display order; `focused` is the anchor when none is shown.
 */
export function selectRange(selection: FilesSelection, order: readonly string[], target: string, focused: string): FilesSelection {
  const anchor = selection.anchor !== null && order.includes(selection.anchor) ? selection.anchor : focused;
  const from = order.indexOf(anchor);
  const to = order.indexOf(target);
  if (from < 0 || to < 0) return selection;
  const held = (index: number): boolean => index === from || selection.paths.has(order[index]!);
  let start = from;
  while (start > 0 && held(start - 1)) start--;
  let end = from;
  while (end < order.length - 1 && held(end + 1)) end++;
  const run = new Set(order.slice(start, end + 1));
  const paths = new Set([...selection.paths].filter((path) => !run.has(path)));
  for (const path of order.slice(Math.min(from, to), Math.max(from, to) + 1)) paths.add(path);
  return { paths, anchor };
}

export function selectAll(selection: FilesSelection, order: readonly string[]): FilesSelection {
  return { paths: new Set(order), anchor: selection.anchor };
}

/** Keeps the rows still shown; the same object when nothing went, so a watch that prunes settles. */
export function pruneSelection(selection: FilesSelection, shown: ReadonlySet<string>): FilesSelection {
  const anchorGone = selection.anchor !== null && !shown.has(selection.anchor);
  const paths = [...selection.paths].filter((path) => shown.has(path));
  if (!anchorGone && paths.length === selection.paths.size) return selection;
  return { paths: new Set(paths), anchor: anchorGone ? null : selection.anchor };
}

/**
 * What an action on `path` acts on: the selection in display order when it holds the row or no row is current (''; VS Code's
 * getContext, explorerView.ts), else the row alone.
 */
export function actionTargets(selection: FilesSelection, order: readonly string[], path: string): string[] {
  return path === '' || selection.paths.has(path) ? order.filter((each) => selection.paths.has(each)) : [path];
}
