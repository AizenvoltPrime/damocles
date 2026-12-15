// The layout grid's editor pane, which every shell editor sits in. Kept apart from monaco.ts, which loads only with the first
// text tab, so the grid can hand it over without pulling Monaco into the shell's first bundle.
let element: HTMLElement | null = null;

export function setEditorPaneElement(next: HTMLElement | null): void {
  element = next;
}

export const editorPaneElement = (): HTMLElement | null => element;
