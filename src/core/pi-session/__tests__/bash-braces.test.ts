import { describe, expect, it } from 'vitest';
import { braceCover, braceExpansion } from '../bash-braces';
import { bashGlobMatch } from '../bash-glob';

// Each word as GNU bash 5.3 expands it (`printf '%s|' <word>`), its quoting kept in pattern form.
const BASH: Array<[string, string[]]> = [
  ['a{b,c}d', ['abd', 'acd']],
  ['{a,b}{c,d}', ['ac', 'ad', 'bc', 'bd']],
  ['{.mcp,a}.json', ['.mcp.json', 'a.json']],
  ['.{claude,y}/settings.json', ['.claude/settings.json', '.y/settings.json']],
  ['x{a,{b,c}}y', ['xay', 'xby', 'xcy']],
  ['{a,b{c,d}}', ['a', 'bc', 'bd']],
  ['{{a,b},c}', ['a', 'b', 'c']],
  ['a{,}b', ['ab', 'ab']],
  ['{,a}', ['', 'a']],
  ['{a..e}', ['a', 'b', 'c', 'd', 'e']],
  ['{a..c..2}', ['a', 'c']],
  ['{a..c..-1}', ['a', 'b', 'c']],
  ['{1..10..3}', ['1', '4', '7', '10']],
  ['{3..1..2}', ['3', '1']],
  ['{1..3..0}', ['1', '2', '3']],
  ['{-1..-3}', ['-1', '-2', '-3']],
  ['{1..+3}', ['1', '2', '3']],
  ['{05..1..2}', ['05', '03', '01']],
  ['{-03..2}', ['-03', '-02', '-01', '000', '001', '002']],
  ['{1..-02}', ['001', '000', '-01', '-02']],
  ['{-0..2}', ['0', '1', '2']],
  ['{a..c}{1..2}', ['a1', 'a2', 'b1', 'b2', 'c1', 'c2']],
  ['{a}', ['{a}']],
  ['{}', ['{}']],
  ['{a,b', ['{a,b']],
  ['a,b}', ['a,b}']],
  ['{ab..c}', ['{ab..c}']],
  ['{1..2..x}', ['{1..2..x}']],
  ['{x..}{a,b}', ['{x..}a', '{x..}b']],
  ['x{a,b}{', ['xa{', 'xb{']],
  ['{a,b}}', ['a}', 'b}']],
  ['{{a,b}', ['{a', '{b']],
  ['a{b}c{d,e}', ['a{b}cd', 'a{b}ce']],
  ['{a{b,c}}', ['{ab}', '{ac}']],
  ['{a..{b,c}}', ['{a..b}', '{a..c}']],
  ['3..2{..2ab{1..3}}', ['3..2{..2ab1}', '3..2{..2ab2}', '3..2{..2ab3}']],
  // an escaped `,` or `}` is text
  ['{a,\\,b}', ['a', '\\,b']],
  ['{a\\,b}', ['{a\\,b}']],
  ['{a,\\}b}', ['a', '\\}b']],
  // a variable and a substitution are not split
  ['${x,y}{a,b}', ['${x,y}a', '${x,y}b']],
  ['{a,${x}}', ['a', '${x}']],
  ['{a,b}$()', ['a$()', 'b$()']],
];

describe('braceExpansion', () => {
  it.each(BASH)('expands %s as bash does', (word, expected) => {
    expect(braceExpansion(word, 1024)).toEqual(expected);
  });

  it('gives undefined past the limit, for a sequence and for a product', () => {
    expect(braceExpansion('{1..1024}', 1024)).toHaveLength(1024);
    expect(braceExpansion('{1..1025}', 1024)).toBeUndefined();
    expect(braceExpansion('{a..z}{a..z}{a..z}', 1024)).toBeUndefined();
    expect(braceExpansion('x{1..9223372036854775807}', 1024)).toBeUndefined();
  });

  it('gives undefined for a letter range through the characters between Z and a, which bash leaves unquoted', () => {
    expect(braceExpansion('{X..b}', 1024)).toBeUndefined();
  });
});

/** A pattern-form word's text: its escapes removed, its `${NAME}` and `$()` parts kept, as the scan reads one. */
const literal = (word: string): string => word.replace(/\\([\s\S])|(\$\{[^}]*\}|\$\(\))/g, (_whole, escaped?: string, kept?: string) => escaped ?? kept ?? '');

describe('braceCover', () => {
  it.each([
    ['f{1..2000}.txt', 'f*.txt', false],
    ['a{b,c{d..z}}e', 'a*e', false],
    ['src/{a..z}{a..z}{a..z}.ts', 'src/***.ts', false],
    ['x/a{a..z}{a..z}{a..z}', 'x/a***', false],
    ['~/.damocles/pi/agent/{a{1..2000},auth}.json', '~/.damocles/pi/agent/*.json', false],
    ['d{1..2000}/x{1..2000}', 'd*/x*', false],
    ['{a{1..2000},.mcp}.json', '*.json', true],
    ['{,a{1..2000}}.json', '*.json', true],
    ['x{,a{1..2000}}.json', 'x*.json', false],
    ['.{a,b{1..2000}}', '.*', false],
    ['{a,b{1..2000}}.{c,d}', '*.*', false],
    ['{,b{1..2000}}.c', '*.c', true],
    ['${HOME}/{a,b{1..2000}}', '${HOME}/*', false],
    ['\\$HO{ME,X{1..2000}}', '\\$HO*', false],
    ['{a,b}{},c}', '*{},c}', false],
    ['[ab]/x{1..2000}', '[ab]/x*', false],
    ['abc', 'abc', false],
  ])('covers %s with %s', (word, cover, dot) => {
    expect(braceCover(word)).toEqual({ cover, dot });
  });

  it.each([
    ['a group that may give a /', '~/{x{1..2000},.damocles/pi/agent}/auth.json'],
    ['a group that may give a leading dot', '~/{x{1..2000},.damocles}/pi/agent/auth.json'],
    ['a group that may give ..', '{x{1..2000},..}/.damocles/pi/agent/auth.json'],
    ['a group that may finish a .. segment', '.{.,x{1..2000}}/{.,y}damocles/pi/agent/auth.json'],
    ['a group before others that may finish a . segment', '{x{1..2000},.}{,y}/a'],
    ['a group that may give ~', '{x{1..2000},~}/.damocles/pi/agent/auth.json'],
    ['a group that may give a variable', '{x{1..2000},${HOME}}/.damocles/pi/agent/auth.json'],
    ['a group that may give nothing at a segment\'s start', 'x/{,a{1..2000}}/y'],
    ['a letter range bash leaves unquoted', '~/.damocles/pi/agent/auth.jso{Z..a}n]'],
    ['a group a name before it would take', '$HO{ME,X{1..2000}}/.damocles/pi/agent/auth.json'],
    ['a group with an escaped character', 'x{a\\,b,c{1..2000}}'],
    ['a stepped letter range bash leaves unquoted', 'a{Z..a..7}b'],
    ['a group that may give nothing before a group', '{,b{1..2000}}.{c,d}'],
    ['a second group that may give a leading dot', '{a,b{1..2000}}{c,.d}'],
    ['a group inside a bracket expression', 'x[{a,b{1..2000}}]'],
    ['a group after a bracket expression in its segment', 'd/[ab]{c,e{1..2000}}'],
  ])('has no cover for %s', (_label, word) => {
    expect(braceCover(word)).toBeUndefined();
  });

  it('is matched by every word a brace word expands to, for random brace words', () => {
    let seed = 0x5eed;
    const random = (n: number): number => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    const atoms = ['a', 'b', 'x1', '.', '..', '/', 'f.txt', '~', '${HOME}', '$()', '\\,', '\\}', '-', '_'];
    const sequences = ['{1..3}', '{a..c}', '{05..1..2}', '{-2..1}', '{z..x..2}', '{0..9..4}'];
    const group = (depth: number): string => {
      if (depth > 1 || random(3) === 0) return sequences[random(sequences.length)]!;
      const parts = Array.from({ length: 1 + random(3) }, () => (random(4) === 0 ? '' : piece(depth + 1)));
      return `{${parts.join(',')}${parts.length === 1 ? ',' : ''}}`;
    };
    const piece = (depth: number): string => Array.from({ length: 1 + random(3) }, () => (random(2) === 0 ? atoms[random(atoms.length)]! : group(depth))).join('');
    let covered = 0;
    for (let n = 0; n < 2000; n++) {
      const word = piece(0);
      const words = braceExpansion(word, 1024);
      const result = braceCover(word);
      if (words === undefined || result === undefined) continue;
      covered++;
      // the scan matches a cover against names below a folder, so a `.`, `..` or empty segment must be the cover's own text
      const coverSegments = literal(result.cover).split('/');
      for (const expanded of words) {
        if (literal(expanded) === '') continue;
        // the cover is a bash pattern as the control-file scan matches it (`TextScan.globMatches` given a cover)
        const matches = bashGlobMatch(result.cover, literal(expanded), { dot: result.dot });
        const leaves = literal(expanded).split('/').some((segment, at, all) => ['', '.', '..'].includes(segment) && coverSegments[at] !== segment && (segment !== '' || at < all.length - 1));
        expect({ word, expanded, cover: result.cover, matches, leaves }).toMatchObject({ matches: true, leaves: false });
      }
    }
    expect(covered).toBeGreaterThan(200);
  });
});
