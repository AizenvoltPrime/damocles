import { describe, expect, it } from 'vitest';
import { psPathSegment, psWildcard } from '../ps-wildcard';

// What `$name -like $pattern` gave in Windows PowerShell 5.1 or pwsh 7.6; they differ only on `İ` and `i` (docs/powershell-wildcards.md).
const LIKE: ReadonlyArray<readonly [pattern: string, name: string, matches: boolean]> = [
  // no negation: `!` and `^` are members
  ['id_rs[!a]', 'id_rsa', true], ['id_rs[!a]', 'id_rs!', true], ['id_rs[!a]', 'id_rsb', false], ['[^a]', '^', true], ['[^a]', 'b', false],
  // a `]` right after `[` is a member; a `]` outside a set is literal
  ['a[]]', 'a]', true], ['[]a]', 'a', true], ['[]a]', ']', true], ['[a-c]]', 'b]', true], ['[a-c]]', 'b', false], ['a]', 'a]', true],
  // `-` first or before `]` is a member; `x-y` a range, ascending
  ['[a-]', '-', true], ['[-a]', '-', true], ['[-a]', 'b', false], ['[a-c-e]', 'd', false], ['[a-c-e]', '-', true], ['[a-c-e]', 'e', true],
  ['[a-]]', '-]', true], ['[a-]]', ']', false], ['[--a]', '-', true], ['[a-a]', 'a', true], ['[[-a]', '`', true], ['[[-]]', '-]', true],
  // a reversed range, a `[` ending a range, an empty or unclosed set: PowerShell refuses the pattern
  ['[c-a]', 'b', false], ['[a--]', '-', false], ['[a-[]', 'a', false], ['[Z-`[]', 'Z', false], ['[]', '[]', false], ['a[b', 'a[b', false], ['q[', 'q[', false],
  ['*[', 'a', false], ['[a`]', 'a', false],
  // `[` inside a set is a member
  ['[a[]', '[', true], ['[[]', '[', true], ['[[]]', '[]', true], ['[-[]', '[', true],
  // ranges compare the name's character in either case with the bounds as written
  ['[A-z]', '_', true], ['[a-c]', 'B', true], ['[A-C]', 'b', true], ['[!-a]', 'b', true], ['[Z-a]', 'z', true], ['[_-a]', 'A', true],
  ['[z-\u0131]', 'i', true], ['[z-\u0131]', 'I', true], ['[J-L]', '\u212A', true], ['[h-j]', '\u0130', true],
  // backtick escapes, inside sets too; a trailing one is literal, except as the whole pattern
  ['`*', '*', true], ['`*', 'a', false], ['a`[b', 'a[b', true], ['[`]]', ']', true], ['[`]]', '`]', false], ['[``a]', '`', true],
  ['[a-`c]', 'b', true], ['[`a-c]', 'b', true], ['a`', 'a`', true], ['a`', 'a', false], ['a*`', 'a`', true], ['`', '', true], ['`', '`', false],
  ['``', '`', true], ['```', '``', true],
  // `\`, `/` and a leading dot are plain characters; `*` and `?` match them
  ['\\a', '\\a', true], ['\\*', '*', false], ['[\\]', '\\', true], ['*', '.x', true], ['?x', '.x', true], ['a?b', 'a/b', true], ['a*', 'a\\b', true],
  // case is ignored, by PowerShell's case rules
  ['AUTH.JSON', 'auth.json', true], ['k', '\u212A', true], ['\u0130', 'i', true], ['\u01C6', '\u01C5', true],
  // `?` is one UTF-16 unit
  ['?', '\u{1F600}', false], ['??', '\u{1F600}', true],
];

describe('psWildcard', () => {
  it.each(LIKE)('%j against %j is %s, as -like reads it', (pattern, name, matches) => {
    expect(psWildcard(pattern)(name)).toBe(matches);
  });

  it('matches in time linear in the name, whatever its run of `*`', () => {
    const pattern = `${'*a'.repeat(200)}b`;
    const name = 'a'.repeat(20000);
    const started = performance.now();
    expect(psWildcard(pattern)(name)).toBe(false);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

// What `Get-ChildItem -Path <folder>\<segment>` gave in a folder holding only `name`, in Windows PowerShell 5.1 or pwsh 7.6.
const PROVIDER: ReadonlyArray<readonly [segment: string, name: string, matches: boolean]> = [
  // a backtick in single quotes reaches the provider and escapes a wildcard character (pwsh 7; 5.1's Get-Content too)
  ['a`[1`].txt', 'a[1].txt', true], ['a`[1`].txt', 'a1.txt', false], ['aut`[h].json', 'auth.json', false],
  // a doubled backtick is read as one first, which then escapes the next character
  ['a``[1].txt', 'a[1].txt', true], ['a``b*', 'ab', true], ['[a]``b', 'ab', true], ['``[', '[', true],
  // the provider reads some backticks in a set as backslashes: `[`-_]` holds `]`, `^` and `_`
  ['[`-_]', ']', true], ['[`-_]', '^', true], ['[]`]', ']', true],
  // trailing dots and spaces stay part of a wildcard
  ['auth.js?n.', 'auth.json', false], ['a* ', 'auth.json', false],
  // dot names, any case, no negation
  ['*', '.damocles', true], ['.D*', '.damocles', true], ['aut[!h].json', 'auth.json', true], ['aut[!x].json', 'auth.json', false],
  // a wildcard segment reads each single backtick as a backslash, which no Windows name holds, and each doubled one as an escape
  ['a`u`t`h`.`j`s`o?', 'auth.json', false], ['a`u`th.js*', 'auth.json', false], ['auth.js`n*', 'auth.json', false], ['a`*', 'a', false], ['`a*', 'a', false],
  ['a``u``t``h.js?n', 'auth.json', true], ['x``y.t*', 'xy.txt', true], ['x````y.t*', 'x`y.txt', true], ['x`y.t*', 'xy.txt', false],
  // a path with no unescaped wildcard opens its name with each doubled backtick read as one and `` `[ `` as `[`, any other backtick kept
  ['a`u`t`h`.`j`s`o`n', 'auth.json', false], ['a`b.txt', 'a`b.txt', true], ['a``b.txt', 'a`b.txt', true], ['a``b.txt', 'ab.txt', false],
  // Windows PowerShell 5.1's Get-Content reads such a name's backticks once more
  ['a```b.txt', 'a``b.txt', true], ['a```b.txt', 'a`b.txt', true],
];

describe('psPathSegment', () => {
  it.each(PROVIDER)('%j may give %j: %s', (segment, name, matches) => {
    expect(psPathSegment(segment)(name)).toBe(matches);
  });

  it('also reads a segment as written, as -LiteralPath does, and without trailing dots and spaces, as Win32 opens it', () => {
    expect(psPathSegment('a[1].txt')('a[1].txt')).toBe(true);
    expect(psPathSegment('a`b')('a`b')).toBe(true);
    expect(psPathSegment('auth.json. ')('auth.json')).toBe(true);
  });

  it('lets `?` match nothing in a path, as about_Wildcards documents for files, though no run showed it', () => {
    expect(psPathSegment('auth?.json')('auth.json')).toBe(true);
    expect(psWildcard('auth?.json')('auth.json')).toBe(false);
  });

  it('reads any number of backticks one way each', () => {
    expect(psPathSegment('``````[x]')('auth.json')).toBe(false);
    expect(psPathSegment('``````[x]')('`[x]')).toBe(true);
  });

  it('opens a folder segment before a wildcard by its name, each doubled backtick read as one', () => {
    expect(psPathSegment('a``b', { wildcardPath: true, last: false })('a`b')).toBe(true);
    expect(psPathSegment('a`b', { wildcardPath: true, last: false })('a`b')).toBe(true);
    expect(psPathSegment('a``b', { wildcardPath: true, last: false })('ab')).toBe(false);
  });
});
