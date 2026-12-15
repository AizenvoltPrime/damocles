import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { backendSourceFiles, BUNDLED_TREES } from '../../../__mocks__/source-tree';

// Every walk runs in the walk process, so a share that stops answering holds only that process's libuv pool: only its serve
// loop calls walkFiles, listTree and listStamps, and every host walks through a walk host (docs/invariants.md "Tool overrides").
describe('walkFiles callers', () => {
  const callersOf = (name: string): string[] => backendSourceFiles(undefined, BUNDLED_TREES)
    .filter((file) => new RegExp(`\\b${name}\\(`).test(readFileSync(file.path, 'utf8')))
    .map((file) => file.rel)
    .sort();

  it('are the walk process alone', () => {
    expect(callersOf('walkFiles')).toEqual(['src/core/search-walk/walk-serve.ts', 'src/core/search-walk/walk.ts']);
    expect(callersOf('listTree')).toEqual(['src/core/search-walk/tree-listing.ts', 'src/core/search-walk/walk-serve.ts']);
    expect(callersOf('listStamps')).toEqual(['src/core/search-walk/stamp-listing.ts', 'src/core/search-walk/walk-serve.ts']);
  });
});
