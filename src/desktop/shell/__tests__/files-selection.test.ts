import { describe, expect, it } from 'vitest';
import { actionTargets, NO_SELECTION, pruneSelection, selectAll, selectOnly, selectRange, toggleSelected, withAnchor, type FilesSelection } from '../files-selection';

// The shown rows in display order.
const ORDER = ['a', 'a/1', 'a/2', 'b', 'c', 'd', 'e'];

const of = (paths: readonly string[], anchor: string | null): FilesSelection => ({ paths: new Set(paths), anchor });
const plain = (selection: FilesSelection) => ({ paths: [...selection.paths].sort(), anchor: selection.anchor });

describe('files selection', () => {
  it('starts empty, and selectOnly selects one row and anchors there', () => {
    expect(plain(NO_SELECTION)).toEqual({ paths: [], anchor: null });
    expect(plain(selectOnly('b'))).toEqual({ paths: ['b'], anchor: 'b' });
  });

  it('toggles a row in or out and moves the anchor to it either way', () => {
    const one = toggleSelected(selectOnly('a'), 'c');
    expect(plain(one)).toEqual({ paths: ['a', 'c'], anchor: 'c' });
    expect(plain(toggleSelected(one, 'a'))).toEqual({ paths: ['c'], anchor: 'a' });
    expect(plain(toggleSelected(NO_SELECTION, 'd'))).toEqual({ paths: ['d'], anchor: 'd' });
  });

  it('moves only the anchor with withAnchor, keeping the selected rows', () => {
    expect(plain(withAnchor(of(['a', 'b'], 'a'), 'd'))).toEqual({ paths: ['a', 'b'], anchor: 'd' });
  });

  it('selects anchor..target in either direction and keeps the anchor', () => {
    expect(plain(selectRange(selectOnly('a/2'), ORDER, 'd', 'a/2'))).toEqual({ paths: ['a/2', 'b', 'c', 'd'], anchor: 'a/2' });
    expect(plain(selectRange(selectOnly('c'), ORDER, 'a', 'c'))).toEqual({ paths: ['a', 'a/1', 'a/2', 'b', 'c'], anchor: 'c' });
  });

  it('replaces the anchor\'s contiguous selected run and keeps the other selected rows, as VS Code\'s changeSelection', () => {
    // the run b..d holds the anchor c; a is apart from it, since a/1 and a/2 are not selected
    const selection = of(['a', 'b', 'c', 'd'], 'c');
    expect(plain(selectRange(selection, ORDER, 'd', 'c'))).toEqual({ paths: ['a', 'c', 'd'], anchor: 'c' });
    const apart = of(['a', 'c', 'd', 'e'], 'd');
    // a is outside the run c..e, so it stays; the run becomes b..d
    expect(plain(selectRange(apart, ORDER, 'b', 'd'))).toEqual({ paths: ['a', 'b', 'c', 'd'], anchor: 'd' });
  });

  it('ranges from an anchor that is not selected itself, keeping every selected row outside it', () => {
    // Ctrl+click took a out again: the anchor stays on a
    const selection = of(['c', 'e'], 'a');
    expect(plain(selectRange(selection, ORDER, 'a/2', 'a'))).toEqual({ paths: ['a', 'a/1', 'a/2', 'c', 'e'], anchor: 'a' });
  });

  it('ranges from the focused row when there is no anchor, which becomes the anchor', () => {
    expect(plain(selectRange(NO_SELECTION, ORDER, 'c', 'a/2'))).toEqual({ paths: ['a/2', 'b', 'c'], anchor: 'a/2' });
    // an anchor no longer shown counts as none
    expect(plain(selectRange(of(['b'], 'gone'), ORDER, 'c', 'b'))).toEqual({ paths: ['b', 'c'], anchor: 'b' });
  });

  it('selects every shown row, keeping the anchor', () => {
    expect(plain(selectAll(of(['b'], 'b'), ORDER))).toEqual({ paths: [...ORDER].sort(), anchor: 'b' });
  });

  it('prunes rows no longer shown and an anchor no longer shown, and returns the same object when nothing changes', () => {
    const selection = of(['a/1', 'b'], 'a/1');
    expect(pruneSelection(selection, new Set(ORDER))).toBe(selection);
    expect(pruneSelection(NO_SELECTION, new Set())).toBe(NO_SELECTION);
    expect(plain(pruneSelection(selection, new Set(['a', 'b'])))).toEqual({ paths: ['b'], anchor: null });
    const anchorOnly = of(['b'], 'gone');
    expect(plain(pruneSelection(anchorOnly, new Set(ORDER)))).toEqual({ paths: ['b'], anchor: null });
  });

  it('acts on the selection in display order when it holds the row, else on the row alone', () => {
    const selection = of(['d', 'a/1', 'b'], 'd');
    expect(actionTargets(selection, ORDER, 'b')).toEqual(['a/1', 'b', 'd']);
    expect(actionTargets(selection, ORDER, 'c')).toEqual(['c']);
    expect(actionTargets(NO_SELECTION, ORDER, 'c')).toEqual(['c']);
  });
});
