import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { braceCover, braceExpansion } from '../bash-braces';
import { bashGlob } from '../bash-glob';

interface Vector {
  readonly word: string;
  readonly expansion: readonly string[];
}

// What bash 5.3 made of each word (docs/bash-brace-expansion.md, section 12).
const VECTORS: readonly Vector[] = JSON.parse(fs.readFileSync(new URL('./bash-braces.vectors.json', import.meta.url), 'utf8'));
const LIMITS = [1, 2, 3, 4, 7, 16, 50, 103, 104, 1024];

describe('braceExpansion against the bash vectors', () => {
  it('gives every vector bash\'s words in bash\'s order', () => {
    expect(VECTORS.length).toBeGreaterThan(2900);
    const mismatches = VECTORS.filter(({ word, expansion }) => JSON.stringify(braceExpansion(word, Infinity)) !== JSON.stringify(expansion));
    expect(mismatches).toEqual([]);
  });

  it('gives undefined exactly when a vector has more words than the limit', () => {
    const mismatches: { word: string; limit: number }[] = [];
    for (const { word, expansion } of VECTORS) {
      for (const limit of LIMITS) {
        const expected = expansion.length > limit ? undefined : expansion;
        if (JSON.stringify(braceExpansion(word, limit)) !== JSON.stringify(expected)) mismatches.push({ word, limit });
      }
    }
    expect(mismatches).toEqual([]);
  });

  it('decides a huge count without listing it, and deep nesting without exhausting the stack', () => {
    expect(braceExpansion('{1..9223372036854775807}{1..9223372036854775807}{a..z}', 1024)).toBeUndefined();
    const deep = `${'{a,'.repeat(20000)}b${'}'.repeat(20000)}`;
    expect(braceExpansion(deep, 1024)).toBeUndefined();
    expect(braceCover(deep)).toEqual({ cover: '*', dot: false });
    expect(braceExpansion('{'.repeat(20000), 1024)).toEqual(['{'.repeat(20000)]);
    expect(braceExpansion('{a}'.repeat(20000), 1024)).toEqual(['{a}'.repeat(20000)]);
  });
});

/** A pattern-form word's text: its escapes removed, its `${NAME}` and `$()` parts kept, as the scan reads one. */
const literal = (word: string): string => word.replace(/\\([\s\S])|(\$\{[^}]*\}|\$\(\))/g, (_whole, escaped?: string, kept?: string) => escaped ?? kept ?? '');
const globChar = (c: string): string => (c === '/' ? c : `\\${c}`);
/**
 * A cover as a bash pattern in which only its live `*` and `?` are wildcards: a word's live `[` makes each expanded word a
 * pattern of its own, which a literal match cannot compare.
 */
const coverGlob = (cover: string): string =>
  cover.replace(/\\([\s\S])|(\$\{[^}]*\}|\$\(\))|([\s\S])/g, (_whole, escaped?: string, kept?: string, plain?: string) =>
    plain === '*' || plain === '?' ? plain : [...(escaped ?? kept ?? plain!)].map(globChar).join(''));
const regexText = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

function seeded(seed: number): { random: (n: number) => number; pick: <T>(list: readonly T[]) => T } {
  let state = seed >>> 0;
  const random = (n: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * n);
  };
  const pick = <T,>(list: readonly T[]): T => list[random(list.length)]!;
  return { random, pick };
}

/** Random pattern-form words (docs/bash-brace-expansion.md, section 2), with seed-determined content. */
function randomWords(seed: number, count: number): string[] {
  const { random, pick } = seeded(seed);
  const atoms = ['a', 'b', 'x1', 'Q', '.', '..', '/', 'f.txt', '.git', '~', '-', '_', '*', '?', '[', ']', '=', ':', '#', '${HOME}', '${x}', '$()', '\\,', '\\}', '\\{', '\\\\', '\\*', '\\ ', '\\$'];
  const junk = ['{', '}', '{}', ',', '}{', '..', '{a', 'b}'];
  const sequences = ['{1..3}', '{a..c}', '{05..1..2}', '{-2..1}', '{z..x..2}', '{0..9..4}', '{1..2x}', '{a..bc}', '{1..}', '{..2}', '{A..C}', '{+1..03}', '{a..e..-2}', '{1..3..0}'];
  const group = (depth: number): string => {
    if (depth > 2 || random(3) === 0) return pick(sequences);
    const parts = Array.from({ length: 1 + random(3) }, () => (random(4) === 0 ? '' : piece(depth + 1)));
    const body = `${parts.join(',')}${parts.length === 1 ? ',' : ''}`;
    return random(10) === 0 ? `{${body}` : `{${body}}`;
  };
  const piece = (depth: number): string =>
    Array.from({ length: 1 + random(3) }, () => {
      const r = random(10);
      if (r < 4) return pick(atoms);
      if (r < 8) return group(depth);
      if (r < 9) return `$${pick(['a', 'HO', 'x_1'])}${group(depth)}`;
      return pick(junk);
    }).join('');
  return Array.from({ length: count }, () => piece(0));
}

/** Random words holding a bracket expression with expressions inside it, around it, or in another path segment. */
function bracketWords(seed: number, count: number): string[] {
  const { random, pick } = seeded(seed);
  const plain = ['a', 'b', 'x', '1', '.', '-', '!'];
  const atoms = [...plain, '*', '?', '[ab]', '[!a]', '[a-c]', '[]a]', '[', ']', '\\[', '\\]'];
  const sequences = ['{1..3}', '{a..c}', '{0..9..4}', '{x..z}'];
  const group = (depth: number): string => {
    if (depth > 1 || random(3) === 0) return pick(sequences);
    const parts = Array.from({ length: 1 + random(3) }, () =>
      Array.from({ length: random(3) }, () => (random(3) === 0 ? group(depth + 1) : pick(random(8) === 0 ? atoms : plain))).join(''));
    return `{${parts.join(',')}${parts.length === 1 ? ',' : ''}}`;
  };
  const piece = (slashes: boolean): string =>
    Array.from({ length: random(4) }, () => {
      const r = random(10);
      if (r < 5) return pick(atoms);
      if (r < 9 || !slashes) return group(0);
      return '/';
    }).join('');
  return Array.from({ length: count }, () => `${piece(true)}[${piece(false)}]${piece(true)}`);
}

// What a file name may hold where a glob reads `*`, `?` or a bracket expression.
const NAME_CHARS = ['a', 'b', 'c', 'x', 'z', '1', '4', '.', '-', '!', '*', '[', ']'];
const GLOB_UNIT = /\\([\s\S])|(\[[!^]?\]?[^\]/\\]*\])|([\s\S])/g;
const matchers = new Map<string, (name: string) => boolean>();
/** Whether bash expands pattern-form word `glob` to `name` (`TextScan.globMatches` given a cover reads one so). */
const globMatches = (name: string, glob: string, dot: boolean): boolean => {
  const key = `${dot}\0${glob}`;
  let matcher = matchers.get(key);
  if (matcher === undefined) matchers.set(key, (matcher = bashGlob(glob, { dot })));
  return matcher(name);
};
/** File names sampled from a pattern-form glob word: each `*`, `?` and bracket expression filled from NAME_CHARS. */
function sampleNames(word: string, pick: <T>(list: readonly T[]) => T, count: number): string[] {
  const units = [...word.matchAll(GLOB_UNIT)].map(([, escaped, bracket, plain]): readonly string[] => {
    if (escaped !== undefined) return [escaped];
    if (bracket !== undefined) {
      const members = NAME_CHARS.filter((c) => globMatches(c, bracket, true));
      return members.length > 0 ? members : [bracket];
    }
    if (plain === '*') return ['', 'a', 'z1'];
    if (plain === '?') return NAME_CHARS;
    return [plain!];
  });
  return Array.from({ length: count }, () => units.map((choices) => pick(choices)).join(''));
}

describe('braceCover against the expansion', () => {
  it('is matched by every word of the expansion and keeps the word\'s text outside its expressions', () => {
    const words = [...VECTORS.map(({ word }) => word), ...randomWords(0xc0ffee, 6000)];
    let covered = 0;
    const failures: object[] = [];
    for (const word of words) {
      const result = braceCover(word);
      const expanded = braceExpansion(word, 4096);
      if (result === undefined || expanded === undefined) continue;
      covered++;
      const pieces = result.cover.split('*').map(regexText);
      // the word is the cover with some of its `*` standing for a brace group, and every expanded word holds the cover's text
      const asWord = new RegExp(`^${pieces.join('(?:\\*|\\{[\\s\\S]*\\})')}$`);
      const asExpanded = new RegExp(`^${pieces.join('[\\s\\S]*')}$`);
      if (!asWord.test(word)) failures.push({ word, cover: result.cover, keepsText: false });
      // the scan matches a cover against names below a folder, so a `.`, `..` or empty segment must be the cover's own text
      const coverSegments = literal(result.cover).split('/');
      for (const one of expanded) {
        const holdsText = asExpanded.test(one);
        const matches = literal(one) === '' || globMatches(literal(one), coverGlob(result.cover), result.dot);
        const leaves = literal(one) !== '' && literal(one).split('/').some((segment, at, all) => ['', '.', '..'].includes(segment) && coverSegments[at] !== segment && (segment !== '' || at < all.length - 1));
        if (!holdsText || !matches || leaves) failures.push({ word, one, ...result, matches, leaves, holdsText });
      }
    }
    expect(failures).toEqual([]);
    expect(covered).toBeGreaterThan(3000);
  });

  it('is matched by every file name an expanded word reaches through a live bracket expression, or is not given', () => {
    const { pick } = seeded(0xb4ac);
    let covered = 0;
    let reached = 0;
    const failures: object[] = [];
    for (const word of bracketWords(0x5b5d, 4000)) {
      const result = braceCover(word);
      const expanded = braceExpansion(word, 4096);
      if (result === undefined || expanded === undefined) continue;
      covered++;
      for (const one of expanded) {
        for (const name of sampleNames(one, pick, 6)) {
          if (name === '' || !globMatches(name, one, false)) continue;
          reached++;
          if (!globMatches(name, result.cover, result.dot)) failures.push({ word, one, name, ...result });
        }
      }
    }
    expect(failures).toEqual([]);
    expect(covered).toBeGreaterThan(250);
    expect(reached).toBeGreaterThan(1500);
  });
});
