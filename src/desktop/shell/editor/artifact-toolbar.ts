// The artifact tab's width in rem below which the actions that overflow leave the toolbar for More.
export const OVERFLOW_BELOW_REM = 28;

export interface ToolbarAction {
  readonly id: string;
  readonly overflows: boolean;
}

export interface ToolbarLayout<A extends ToolbarAction> {
  readonly inline: readonly A[];
  readonly overflow: readonly A[];
}

/** Where each action shows in a tab `widthRem` wide; undefined, a tab not measured yet, lays out as wide. */
export function toolbarLayout<A extends ToolbarAction>(actions: readonly A[], widthRem: number | undefined): ToolbarLayout<A> {
  const narrow = widthRem !== undefined && widthRem < OVERFLOW_BELOW_REM;
  return {
    inline: actions.filter((action) => !(narrow && action.overflows)),
    overflow: actions.filter((action) => narrow && action.overflows),
  };
}
