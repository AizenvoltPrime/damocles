import type { FileRefs, FilesClipboardChanged } from '../../preload/shell-channels';

export interface FilesClipboardItem {
  readonly op: 'copy' | 'cut';
  readonly refs: FileRefs;
}

/** One window's Files clipboard: Copy and Cut hold the entries of one project; a cut is dimmed in the tree until a paste or Escape clears it. */
export class FilesClipboard {
  private item: FilesClipboardItem | undefined;
  private readonly changed: (change: FilesClipboardChanged) => void;

  constructor(changed: (change: FilesClipboardChanged) => void) {
    this.changed = changed;
  }

  set(op: FilesClipboardItem['op'], refs: FileRefs): void {
    this.item = { op, refs: { projectKey: refs.projectKey, relativePaths: [...refs.relativePaths] } };
    this.changed(op === 'cut' ? { cut: this.item.refs } : {});
  }

  current(): FilesClipboardItem | undefined {
    return this.item;
  }

  // Escape, and a paste that consumed a cut; a copy stays for the next paste
  clearCut(): void {
    if (this.item?.op !== 'cut') return;
    this.item = undefined;
    this.changed({});
  }
}
