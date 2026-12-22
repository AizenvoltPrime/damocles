import type { ShellEditorTab } from '../../preload/shell-channels';

export const TEXT_KINDS: ReadonlySet<ShellEditorTab['kind']> = new Set(['code', 'untitled', 'settings', 'log']);

/** The side a diff with a side main does not display shows as text, null when neither is; undefined for a two-sided text diff. */
export function diffTextSide(sides: NonNullable<ShellEditorTab['diff']>['sides']): 'original' | 'modified' | null | undefined {
  if (sides === undefined) return undefined;
  return sides.original.kind === 'text' ? 'original' : sides.modified.kind === 'text' ? 'modified' : null;
}

// docs/invariants.md "Keyboard focus moves only for the user". Mirrors the component order of EditorPane.vue.
export function tabFocusTarget(tab: ShellEditorTab): 'editor' | 'page' | 'tab' {
  switch (tab.kind) {
    case 'code':
    case 'untitled':
    case 'settings':
    case 'log':
    case 'merge':
    case 'browser':
      return 'editor';
    case 'searchEditor':
      return tab.documentId === undefined ? 'tab' : 'editor';
    case 'diff':
      return diffTextSide(tab.diff?.sides) === null ? 'tab' : 'editor';
    case 'artifact':
      return tab.artifact?.accessAsk ? 'editor' : 'page';
    case 'htmlPreview':
    case 'designPreview':
      return 'page';
    case 'markdownPreview':
    case 'image':
    case 'media':
    case 'pdf':
    case 'notDisplayed':
    case 'changes':
    case 'review':
    case 'timeline':
    case 'jobLog':
    case 'artifactGallery':
    case 'terminal':
      return 'tab';
  }
}
