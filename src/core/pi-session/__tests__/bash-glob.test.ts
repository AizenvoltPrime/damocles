import { describe, expect, it } from 'vitest';
import { bashGlob, bashGlobMatch } from '../bash-glob';

// What GNU bash 5.3 (Git Bash, C locale) gave for each pair with `case "$name" in $pattern)`, extglob off (docs/bash-glob.md).
const CASES: ReadonlyArray<readonly [pattern: string, name: string, matches: boolean]> = [
  // escapes and wildcards
  ['\\x', 'x', true], ['\\*', '*', true], ['a\\*', 'ab', false], ['a\\\\b', 'a\\b', true], ['a\\', 'a\\', true], ['', '', true], ['*', '', true],
  // a lone trailing backslash is literal, except after a run of `*` and `?`
  ['?\\', 'x\\', true], ['*\\', 'x\\', false], ['*?\\', '*\\', false], ['*a\\', 'ba\\', true], ['*\\a', 'a', true],
  // negation, a leading `]`, ranges
  ['[!a]', 'x', true], ['[^a]', 'x', true], ['[^^]', '^', false], ['[!]a]', ']', false], ['[!]a]', 'x', true], ['[]a]', ']', true],
  ['[a-]', '-', true], ['[-a]', '-', true], ['[a-]b]', '-b]', true], ['[a-a-c]', 'b', false], ['[a-a-c]', '-', true], ['[--0]', '.', true],
  ['[z-a]', 'm', false], ['[a\\-z]', 'm', false], ['[a\\-z]', '-', true], ['[\\a-c]', 'b', true], ['[a-\\]]', ']', false],
  // escapes inside brackets
  ['[\\!a]', '!', true], ['[\\!a]', 'b', false], ['[\\]a]', ']', true], ['[\\\\]', '\\', true], ['[\\a]', '\\', false],
  // a `[` that never closes is literal
  ['[]', '[]', true], ['[]', ']', false], ['[]a', '[]a', true], ['[!]', '[!]', true], ['[a\\]', '[a]', true], ['[\\', '[\\', true], ['[a-\\', '[a-\\', true],
  ['[]-/*', '[]-/x', true], ['[[ab', '[[ab', true], ['[![ab', '[![ab', true], ['[[]', '[', true], ['[[]a', '[a', true],
  // after a member holds the character, the `]` is found reading elements without ranges, and a `[` with no `]` then is literal
  ['[aa-[:digit:][', 'd[', true], ['[aa-[:digit:][', 'a[', false], ['[\\a-ca-[=b=]]', 'a', true], ['[\\a-ca-[=b=]]', '=]', true],
  ['[]+@[^=a-[:digit:]', '[]+@_', true], ['[[[:digit:]Q', '[[dQ', true], ['[a[.].]Q', '[a..]Q', true],
  // character classes
  ['[[:alpha:]]', 'a', true], ['[[:ALPHA:]]', 'a', false], ['[[:foo:]]', 'a', false], ['[[:foo:]x]', 'x', true], ['[![:foo:]]', 'a', true],
  ['[[:word:]]', '_', true], ['[[:xdigit:]]', 'x', false], ['[[:graph:]]', ' ', false], ['[[:print:]]', ' ', true], ['[[:punct:]]', '~', true],
  ['[[:alpha:]', '[a', true], ['[[:alpha]]', 'a]', true], ['[[:a]b:]]', ':b:]]', true], ['[[:]:]]', '::]]', true], ['[[:al\\pha:]]', 'b', true],
  ['[[:alpha\\:]]', 'a', true], ['[[:alpha:\\]]', 'a]', false], ['[[:al\\]pha:]]', 'p]', true], ['[[:alpha:]-c]', '-', true], ['[a-[:digit:]]', 'd]', true],
  // collating symbols and equivalence classes
  ['[[.a.]]', 'a', true], ['[[.hyphen.]]', '-', true], ['[[.space.]]', ' ', true], ['[[.SPACE.]]', ' ', false], ['[[.ab.]]', 'a', false],
  ['[[.].]]', ']', true], ['[[.]]', '.]', true], ['[[.\\.]]', '\\', true], ['[[.a\\.]]', 'a', false], ['[[.x.]-z]', 'y', true],
  ['[a-[.ab.]]', '~', true], ['[[.ab.]-z]', 'z', false], ['[c-[.]', '.', true], ['[[=a=]]', 'a', true], ['[[=]=]]', '[=]]', true],
  ['[[=a]=]]', 'a=]]', true], ['[[=\\=]]', '\\', true], ['[[=ab=]]', 'a', false], ['[a-[=z=]]', 'z]', true],
  // extglob is off: its syntax is text
  ['!(x)', '!(x)', true], ['!(x)', 'ab', false], ['@(x)', 'x', false], ['*(a)uth', 'auth', false], ['a(u|x)th', 'auth', false],
  // bytes in the C locale
  ['?', 'é', false], ['??', 'é', true], ['[a-[.ab.]][a-[.ab.]]', 'é', true],
];

describe('bashGlobMatch', () => {
  it.each(CASES)('%j against %j is %s, as bash reads it', (pattern, name, matches) => {
    expect(bashGlobMatch(pattern, name, { dot: true })).toBe(matches);
  });

  it('matches each `/` only by a `/`, splitting the pattern there before reading its brackets', () => {
    expect(bashGlobMatch('*', 'a/b', { dot: true })).toBe(false);
    expect(bashGlobMatch('*/*', 'a/b')).toBe(true);
    expect(bashGlobMatch('d[/]f', 'd/f')).toBe(false);
    expect(bashGlobMatch('d[/]f', 'd[/]f')).toBe(true);
    expect(bashGlobMatch('d\\/*', 'd/f')).toBe(true);
    expect(bashGlobMatch('[]-a/]*', 'a')).toBe(false);
  });

  it('matches a segment\'s leading dot only explicitly, unless `dot`', () => {
    for (const pattern of ['*', '?x', '[.]x', '[!a]x', '[[:punct:]]x', '[[.period.]]x']) {
      expect({ pattern, matches: bashGlobMatch(pattern, '.x') }).toEqual({ pattern, matches: false });
      expect({ pattern, matches: bashGlobMatch(pattern, '.x', { dot: true }) }).toEqual({ pattern, matches: true });
    }
    expect(bashGlobMatch('.*', '.x')).toBe(true);
    expect(bashGlobMatch('\\.x', '.x')).toBe(true);
    expect(bashGlobMatch('d/*', 'd/.h')).toBe(false);
    expect(bashGlobMatch('d/.*', 'd/.h')).toBe(true);
  });

  it('with `nocase`, matches a letter in either case, a negated bracket expression included', () => {
    expect(bashGlobMatch('AUTH.json', 'auth.json', { nocase: true })).toBe(true);
    expect(bashGlobMatch('[!a]uth.json', 'auth.json', { nocase: true })).toBe(true);
    expect(bashGlobMatch('[!A]uth.json', 'auth.json', { nocase: true })).toBe(true);
    expect(bashGlobMatch('[!a]uth.json', 'auth.json')).toBe(false);
    expect(bashGlobMatch('[[:upper:]]', 'a', { nocase: true })).toBe(true);
  });

  it('reads a UTF-8 locale by character, a non-ASCII class member or an equivalence class as possible', () => {
    expect(bashGlobMatch('?', 'é', { locale: 'UTF-8' })).toBe(true);
    expect(bashGlobMatch('?', 'é', { locale: 'any' })).toBe(true);
    expect(bashGlobMatch('??', 'é', { locale: 'any' })).toBe(true);
    expect(bashGlobMatch('[à-ê]', 'é', { locale: 'UTF-8' })).toBe(true);
    expect(bashGlobMatch('[à-ê]', 'e', { locale: 'UTF-8' })).toBe(false);
    expect(bashGlobMatch('[[:alpha:]]', 'é', { locale: 'UTF-8' })).toBe(true);
    expect(bashGlobMatch('[![:alpha:]]', 'é', { locale: 'UTF-8' })).toBe(true);
    expect(bashGlobMatch('[[:ascii:]]', 'é', { locale: 'UTF-8' })).toBe(false);
    expect(bashGlobMatch('[[=e=]]', 'É', { locale: 'UTF-8' })).toBe(true);
    expect(bashGlobMatch('[[=e=]]', 'E')).toBe(true);
    expect(bashGlobMatch('[[=e=]]', 'f')).toBe(false);
  });

  it('takes time linear in the name for a pattern of many stars', () => {
    const match = bashGlob(`${'*a'.repeat(30)}*b`);
    const name = 'a'.repeat(20000);
    const started = performance.now();
    expect(match(name)).toBe(false);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});
