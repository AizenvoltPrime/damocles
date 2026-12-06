import { describe, expect, it } from 'vitest';
import { elementRefs, pageRefs, srcsetUrls } from '../page-refs';

const img = (srcset: string) => ({ tagName: 'IMG', textContent: null, getAttribute: (name: string) => (name === 'srcset' ? srcset : null) });

describe('srcsetUrls', () => {
  it('reads each candidate URL to whitespace, so a data: URL keeps its comma', () => {
    const value = 'data:image/png;base64,AAAA 1x, assets/logo.png 2x';
    expect(srcsetUrls(value)).toEqual([{ url: 'data:image/png;base64,AAAA', start: 0 }, { url: 'assets/logo.png', start: value.indexOf('assets') }]);
  });

  it('drops the commas a URL ends with and skips descriptors to the next comma outside parentheses', () => {
    expect(srcsetUrls('a.png, b.png 2x,c.png (x, y) 3x,  d.png,, e.png').map((candidate) => candidate.url)).toEqual(['a.png', 'b.png', 'c.png', 'd.png', 'e.png']);
    expect(srcsetUrls('a.png,b.png 2x').map((candidate) => candidate.url)).toEqual(['a.png,b.png']);
    expect(srcsetUrls(' ,, ')).toEqual([]);
  });
});

describe('elementRefs', () => {
  it('lists a srcset candidate per URL, a data: candidate whole', () => {
    expect(elementRefs(img('data:image/png;base64,AAAA 1x, assets/logo.png 2x')).map((ref) => ref.ref)).toEqual(['data:image/png;base64,AAAA', 'assets/logo.png']);
  });

  it('reads the srcset of a whole page the same way', () => {
    expect(pageRefs('<img srcset="data:image/gif;base64,R0lG,AA 1x, a.png 2x">').refs).toEqual(['data:image/gif;base64,R0lG,AA', 'a.png']);
  });
});
