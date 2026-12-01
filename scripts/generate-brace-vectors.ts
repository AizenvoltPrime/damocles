// Regenerates src/core/pi-session/__tests__/bash-braces.vectors.json by running GNU bash on pattern-form words
// (docs/bash-brace-expansion.md, sections 12 and 13). Run: node scripts/generate-brace-vectors.ts
// BRACE_VECTORS_BASH names another bash binary by absolute path. The output depends on the seed and the bash version only.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASH = process.env['BRACE_VECTORS_BASH'] ?? (process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\bash.exe' : '/bin/bash');
const OUTPUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/core/pi-session/__tests__/bash-braces.vectors.json');
const SEED = 0x5eedb7ac;
const RANDOM_WORDS = 2400;
const CANDIDATES = 4000;
// A random word with more expansions than this is left out, to keep the vectors file small.
const MAX_RANDOM_EXPANSIONS = 120;
// The generator never writes an integer sequence with more terms than this: bash would try to allocate them all.
const MAX_SEQUENCE_TERMS = 40n;

// Private-use characters bash treats as plain text. SUFFIX keeps an empty expansion a word; it trails the word because
// bash reads a word's first two characters specially (a leading `{}`). The escape, parameter and value tags are
// allocated upward from their bases, so the ranges must not meet.
const SUFFIX = '\uE000';
const SUBSTITUTION = '\uE001';
const DOLLAR = '\uE002';
const TILDE = '\uE003';
const SUBSTITUTION_VALUE = '\uE004';
const ESCAPE_BASE = 0xe100;
const PARAMETER_BASE = 0xe400;
const VALUE_BASE = 0xe800;
const PRIVATE_USE = /[\uE000-\uF8FF]/;

/** Words that exercise each rule of docs/bash-brace-expansion.md, in its section order. */
const RULE_WORDS: readonly string[] = [
  // no brace expression
  'abc', '', 'a,b', '{', '}', '}{', '{}', 'x{}y', '{a}', '{{{a}}}', '{a}{b}{c}', '{a..}', '{..}', '{...}', '{,', ',}',
  // comma alternatives
  'a{b,c}d', '{a,b}', '{a,b,c,d,e}', '{,}', '{,,}', '{a,}', '{,a}', '{,a,}', '{a,,b}', '{a,b,}', 'a{,}b', 'a{,}', '{.mcp,a}.json',
  '.{claude,y}/settings.json', '{a,b}c{d,e}f', '{a,b}{c,d}', 'a{,b}{,c}', '{a,b},{c,d}', 'x={a,b}', '{a,b}=c', '{a.,.b}',
  '{a..c,d}', '{a,b..c}', '{1.,..3}',
  // nesting
  'x{a,{b,c}}y', '{a,b{c,d}}', '{{a,b},c}', 'a{b{c,d}e,f}g', '{a,{b,c}d,e}', 'x{y,z{1,2}w}v', '{a,{b,{c,{d,e}}}}', '{,{,{,}}}',
  '{,{,}}x', '{{1..3},a}', '{a,{},b}', '{a,{b}c}', '{{a,b}}', '{{{a,b}}}', '{{,}}',
  // unmatched and literal braces around expressions
  '{a,b', 'a,b}', 'x{a,b}{', '{a,b}}', '{{a,b}', '{a,b}{c,d', '{a,b}{{c,d}', '{a,b}}{c,d}}', '}}}{{{a,b}', '}{a,b}{', '{}{a,b}',
  '{a,b}{}{c,d}', '{a,b}{c}{d,e}', 'a{b}c{d,e}', '{a{b,c}}', '{a{b,c}', '{a,{b,c}', '{a,{b,}', '{a,b{c,d}', '{a,b{}', '{a,}}',
  '{{a}{b,c}}', '{a}}{b,c}', '{a,b}{a..', '{x..}{a,b}',
  // the search for the closing brace: a `}` with no comma before it is text, a `..` before it may end the search
  'x{},z,}', 'x{},z}', 'x{},}', 'x{}}', 'x{{}}', 'x{{},a}', 'x{{}},a}', '{{}},a}', '{{},c},d}', '{a,{},c}}', '{a,b{},c}}',
  'x{}{},a}', 'x{}{a,b}', 'x{},{a,b}}', 'x{a}b,c}', '{a}b,c}', 'x{a}{b,c},d}', 'x{a},b}', 'x{a}},b}', 'x{a}}}b,c}',
  'x{a}{,}}', 'x{a}b{,}c}', 'x{a}{b}c,d}', 'x{a}b}c,d}', 'x{a}b{c}d,e}', 'x{a}b{c,d}e,f}', 'x{a}b,c}{d,e}', 'x{{a}b,c}',
  'x{a}{{b},c}', 'x{a,b}}c,d}', 'x{,a}}', 'x{a..}b,c}', 'x{..}a,b}', 'x{1..}a,b}', 'x{1..}2}b,c}', 'x{a..}}b,c}',
  'x{a..}..}b,c}', 'x{..}..}b,c}', 'x{a}}..}b,c}', 'x{a}..}b,c}', 'x{}..}a,b}', 'x{a..,b}', 'x{.,..}', 'x{a..}{b..}c,d}',
  'x{a..}{b..c}d,e}', 'x{a}.}..b,c}', 'x{,..b}c}', 'x{a.b}c,d}', 'x{..2}a,b}', 'x{a..bc}d,e}', 'x{a..b..c}d,e}',
  'x{1..2..}a,b}', 'x{1..2..3..}a,b}', 'x{...}a,b}', 'x{a...}b,c}', 'x{1..a}b,c}', 'x{a..b..}c,d}', 'x{1..2..x},y}',
  'x{a..}1..2}b,c}', 'x{}..2}a,b}', 'x{1}..2}a,b}', 'x{a}..c}', 'x{a}1..3}', 'x{a..\\}b}c,d}', 'x{a..\\}b,c}', 'x{a..b,c}',
  'x{a..{b,c}}d,e}', 'x{a..b{c,d}e}f,g}', 'x{{1..2}}a,b}', 'x{{a,b}..c}d,e}', 'x{{a,b}c}d,e}', 'x{a}b{c..d}e}f,g}',
  'x{a..b}c,d}', 'x{a..c}b,d}', 'x{a..b}..}c,d}', 'x{1..3}b..4}', 'x{a..c}{b}d,e}', 'x{a}{1..3}', 'x{1..3}{a}',
  'x{a..${x}}c,d}', 'x{a}${x}..b}', 'x{${x}..}a,b}',
  // a failed sequence: a group that looks like one is skipped whole, any other group gives up its opening brace only
  '{1..2x}{}{a,b},y}', '{a..1x}{}{a,b},y}', '{1..ax}{}{a,b},y}', '{..1x}{}{a,b},y}', '{x1..2x}{}{a,b},y}', '{1x..2}{}{a,b},y}',
  '{1..2..x}{}{a,b},y}', '{1..2..3x}{}{a,b},y}', '{a..b..x}{}{a,b},y}', '{a..bb}{}{a,b},y}', '{1..-x}{}{a,b},y}',
  '{1..+2x}{}{a,b},y}', '{ab..c}{}{a,b},y}', '{a..b.}{}{a,b},y}', '{a..b..}{}{a,b},y}', '{aa..b..1}{}{a,b},y}',
  '{a..1..1}{}{a,b},y}', '{A..b..x}{}{a,b},y}', '{a..bx..1}{}{a,b},y}', '{-1..2x}{}{a,b},y}', '{-..2}{}{a,b},y}',
  '{1..2.5}{}{a,b},y}', '{1.5..3}{}{a,b},y}', '{01x..2}{}{a,b},y}', '{0x1..3}{}{a,b},y}', '{1...3}{}{a,b},y}',
  '{a...c}{}{a,b},y}', '{a..b.x}{}{a,b},y}', '{a..b-}{}{a,b},y}', '{a..b1}{}{a,b},y}', '{a..b$}{}{a,b},y}',
  '{a..B.}{}{a,b},y}', '{Z..a.}{}{a,b},y}', '{a.a..b.}{}{a,b},y}', '{99999999999999999999..1}{}{a,b},y}',
  '{1..2..9223372036854775808}{}{a,b},y}', '{9223372036854775807..-1}{}{a,b},y}', '{a..b{c}}{}{a,b},y}',
  '{9{c..d}..1x}', '{9{1..2}..cx}', '{9{{1..2},c}..x}', '{9{{a..b},c}..x}', '{9{{a..1},b}..x}', '{9{c,{a..1}}..x}',
  '{9{a,b}..x}', '{9{a,,#{,}}..x}', '{9{{a},c}..x}', '{9{{a..1},b}}', '{9{{a..1},b}x,y}', '{9{{a..1},b}..}', '{{c,d}..1x}',
  '{{c,d}..x}', 'x{{1..2}}a..b}c,d}', '{1..2x}{}{a,b}', '{1..2x}{{a,b}', '{1..2x}}{a,b}', '{a,b}{1..2x}{}{c,d},e}',
  '{1..2x}{}', 'x{{1..2x}{},a}', '{1..2x}{},y}', '{1..2x}{}x,y}', '{..x}{},a}', '{..x}{}{a,b},y}', '{a..bc}{}{a,b},y}',
  'x{{1..2}..}a,b}', 'x{{1..2}x..}a,b}', 'x{{1..2}}..}a,b}', 'x{{a..1}b,c}', 'x{a,{b..1}}', 'x{{a..1},b}', 'x{{a..b},c}',
  'x{c{a..1}d,e}', 'x{c{a..1}}d,e}', 'x{{1..2..x},b}', 'x{a,{x{..2}}}',
  // a word or a postamble that starts with `{}`
  '{},z,}', '{},z}', '{},}', '{}}', '{}a,b}', '{}x,y}', '{},{a,b}}', '{}{},c}', '{}x{},c}', '{}{},{}}', '{}{a}b,c}', '{}x}a,b}',
  '{}..}', '{}{,c}', '{},c}{a,b}', '{}{a,b}{},c}', '{a,b}{},c}', 'x{a,b}{},c}', '{a,b}x{},c}', '{a,b}{},c}{d,e}',
  '{a,b}x{}..}c,d}', '${x}{},a}', '\\{{},a}', '{{},a}', '{{},}', '{{},{}}', '{},{}', 'x{},{}}', '{a,{},b}', '{x,{},y}',
  // integer sequences
  '{1..5}', '{5..1}', '{0..0}', '{1..1}', '{1..10..3}', '{10..1..3}', '{10..1..-3}', '{1..10..3}x', '{1..5..2}', '{5..1..2}',
  '{1..6..2}', '{6..1..4}', '{1..5..10}', '{0..10..5}', '{-5..5..5}', '{-3..3..2}', '{3..-3..2}', '{-1..-3}', '{-3..-1}',
  '{-5..-10..2}', '{1..-1}', '{3..1..2}', '{1..3..0}', '{1..3..-0}', '{1..3..00}', '{1..3..-1}', '{3..1..-1}', '{1..3..+1}',
  '{1..3..01}', '{1..3..-01}', '{1..10..05}', '{-1..1..+1}', '{+1..3}', '{1..+3}', '{+5..-5..5}', '{a..c}{1..2}', '{1..2}{01..2}',
  // zero padding
  '{01..3}', '{1..03}', '{001..10..4}', '{05..1..2}', '{007..9}', '{9..007}', '{08..10}', '{010..8}', '{05..5}', '{5..05}',
  '{0001..1}', '{000000000000000000001..3}', '{-01..2}', '{-1..02}', '{-03..2}', '{1..-02}', '{-0..2}', '{-0..0}', '{-0..-0}',
  '{0..-0}', '{+0..-0}', '{00..00}', '{-00..-00}', '{00..2}', '{0..02}', '{-0..02}', '{-00..2}', '{-1..003}', '{-10..001}',
  '{01..-1}', '{01..-10}', '{-001..1}', '{0..-01}', '{00..-1}', '{-01..-1}', '{1..-00}', '{-0..-02}', '{-1..-03}', '{-5..05}',
  '{-8..-010..2}', '{+01..3}', '{+00..2}', '{+0..2}', '{+01..03}', '{+1..03}', '{01..+3}', '{1..+03}', '{01..+30}',
  // 64-bit limits
  '{9223372036854775806..9223372036854775807}', '{9223372036854775807..9223372036854775806}',
  '{9223372036854775807..9223372036854775808}', '{99999999999999999999..99999999999999999998}',
  '{-9223372036854775808..-9223372036854775807}', '{-9223372036854775809..-9223372036854775808}',
  '{1..2..9223372036854775807}', '{1..2..9223372036854775808}', '{1..2..-9223372036854775807}', '{1..2..-9223372036854775808}',
  '{9223372036854775800..9223372036854775807..5}', '{-1..9223372036854775806..9223372036854775807}',
  '{-1..9223372036854775807..9223372036854775807}', '{-9223372036854775808..-1..9223372036854775807}',
  '{-9223372036854775808..0..9223372036854775807}', '{9223372036854775807..0..9223372036854775807}',
  '{9223372036854775807..-1..9223372036854775807}', '{9223372036854775807..-1}', '{-9223372036854775808..9223372036854775807}',
  '{0..4294967296..2147483648}', '{1..3..4294967297}', '{1..3..18446744073709551617}', '{a..z..9223372036854775807}',
  '{a..z..9223372036854775808}', '{a..z..-9223372036854775807}', '{a..z..-9223372036854775808}',
  // letter sequences (none crossing from Z to a)
  '{a..e}', '{e..a}', '{a..a}', '{A..C}', '{z..x}', '{a..e..2}', '{a..e..-2}', '{e..a..2}', '{a..c..2}', '{a..c..-1}',
  '{a..c..0}', '{a..c..-0}', '{a..c..+1}', '{a..c..01}', '{a..c..05}', '{a..e..10}', '{a..z..13}', '{A..Z..5}', '{z..a..5}',
  // not sequences
  '{1..a}', '{a..1}', '{aa..c}', '{ab..c}', '{1.5..3}', '{1..3..1.5}', '{1..2..x}', '{a..c..x}', '{a..c..}', '{1..}', '{..2}',
  '{1..2..}', '{10..9..}', '{1..2..3..4}', '{a..b..c..d}', '{a...c}', '{1...3}', '{-a..c}', '{0x1..3}', '{--1..3}', '{1..3..--1}',
  '{-+1..3}', '{+-1..3}', '{1..-+3}', '{1..3..-}', '{1..3..+}', '{+..3}', '{-..3}', '{a..{b,c}}', '{a..c{1,2}}', '{{a,b}..c}',
  '{a..{b..c}}', '{a..c}..{1..2}', '3..2{..2ab{1..3}}', '{a{b..d}}', '{a..c}}', '{{a..c}', '{1..3}{,}x',
  // escapes
  '{a,\\,b}', '{a\\,b}', '{a\\,b,c}', '{a,\\}b}', '{a,b\\}', '{a,b\\}c}', '{a,b\\}}', '\\{a,b}', '\\{a,b\\}', '{a,b}\\{c,d}',
  '{a,b}\\}', '\\{{a,b}\\}', '{a,b}\\\\{c,d}', '\\\\{a,b}', '{a,b\\\\}', '{a\\\\,b}', '{\\\\..c}', '\\\\\\{a,b}', '{a,\\\\\\,b}',
  '{a,\\ b}', '{\\ ,b}', '{a,\\\tb}', '{\\*,\\?}', '{\\[,\\]}', "{a,\\'b\\'}", '{a,\\"b\\"}', '{a,\\`b\\`}', '{\\(,\\)}x',
  '{\\<,\\>}', '{\\!,b}', '{a,b}\\$', '$x{\\a..c}', '$x{a..\\c}', '$x{\\1..3}', '$x{1..\\3}', '$x{1..3..\\2}', '$x{1\\0..12}',
  // parameters, substitutions and dollars
  '${x}{a,b}', '{a,${x}}', '${x}}{a,b}', '{${x},b}', '{a,b}${x}{c,d}', '${x}${x}{a,b}', '{${x}${x},c}', '{a,${x}',
  'x{1..3}${x}', '{a..c}${HOME}', '{a,b}$()', '{a,$()}', '$(){a,b}', '{a,b}$(){c,d}', '{$(),$()}', '$HO{ME,X}', '$a{b,c}',
  '$x{a,b}', '$a{b,c}\\d', '{$,x}HOME', '{a,$}', '{a,$,b}', '{a,b}$', '\\${a,b}', 'x\\${a,b}', '{\\$,x}{a,b}', '$\\{a,b}',
  '{\\$x,b}', '{a,$}{b}', '{a,$}.{b,c}', '$,{a,b}', '{a,b}$/x', '{a,$[1,2]}', '$[{a,b}]',
  // tilde
  '~{a,b}', '{a,b}~', '~/{a,b}', '{~,x}', '{~,x}/p', '{a,~}', '{,~}x', '~/.damocles/{a,b}.json',
  // glob characters stay
  '{a,b}*', '{*,?}', '{a,b}[c,d]', '[{a,b}]', '{a,b}?{c,d}*',
  // braceCover examples
  '{a,b{c,d}}e', '{a,.b}.json', '{,a}.json', 'x{,a}.json', '.{.,x}/{.,y}d', '{x,.}{,y}/a', 'x/{,a}/y', 'd{1..3}/x{1..3}',
  'src/{a..c}{a..c}.ts', '{a,b}{c,.d}', '{x,..}/a', '{a,.}', '{a,b}.{c,d}',
];

type Piece =
  | { readonly kind: 'escape'; readonly char: string }
  | { readonly kind: 'parameter'; readonly name: string }
  | { readonly kind: 'substitution' }
  | { readonly kind: 'dollar' }
  | { readonly kind: 'tilde' }
  | { readonly kind: 'char'; readonly char: string };

const PARAMETER_AT = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/y;
const NAME_START = /^[A-Za-z_]$/;
const NAME_CHAR = /^[A-Za-z0-9_]$/;
// What a live `$` is never followed by in pattern form (the parser gives `$()` for these).
const DOLLAR_SPECIAL = /^[0-9?@*#!$\-{(]$/;
// What bash reads after a `$` as a special parameter or an expansion, which the replay does not model (`$[` is arithmetic).
const DOLLAR_EXPANDS = /^[0-9?@*#!$\-{([]$/;
// The characters the parser escapes in a pattern word, and the name characters it also escapes after a bare `$`.
const ESCAPED_SPECIAL = /^[\\*?[\]{},$'"`()<>!\s]$/;
const ESCAPED_NAME = /^\w$/;
const LIVE_FORBIDDEN = /^[\s'"`()<>;|&]$/;
const LETTER_SEQUENCE = /\{([A-Za-z])\.\.([A-Za-z])(?:\.\.[+-]?[0-9]+)?\}/g;
// Variables the replay leaves alone: bash's own and the ones that change how it runs.
const RESERVED_NAME = /^(BASH.*|EUID|UID|PPID|SHELLOPTS|RANDOM|SRANDOM|SECONDS|LINENO|FUNCNAME|GROUPS|IFS|PATH|OPTIND|OPTARG|OPTERR|HISTCMD|EPOCHSECONDS|EPOCHREALTIME|_|PIPESTATUS|DIRSTACK|PWD|OLDPWD|COMP.*|READLINE.*|HOSTNAME|HOSTTYPE|MACHTYPE|OSTYPE|SHLVL|PS[0-9]|LC_.*|LANG|POSIXLY_CORRECT|ENV|CDPATH|GLOBIGNORE|TIMEFORMAT|TMOUT)$/;

/** A pattern-form word's pieces: escapes, `${NAME}`, `$()`, other `$`, `~` and plain characters; undefined for a trailing `\`. */
function piecesOf(word: string): Piece[] | undefined {
  const out: Piece[] = [];
  for (let i = 0; i < word.length; i++) {
    const ch = word[i]!;
    if (ch === '\\') {
      if (i + 1 >= word.length) return undefined;
      out.push({ kind: 'escape', char: word[++i]! });
    } else if (ch === '$') {
      PARAMETER_AT.lastIndex = i;
      const parameter = PARAMETER_AT.exec(word);
      if (parameter !== null) {
        out.push({ kind: 'parameter', name: parameter[1]! });
        i += parameter[0].length - 1;
      } else if (word.startsWith('$()', i)) {
        out.push({ kind: 'substitution' });
        i += 2;
      } else {
        out.push({ kind: 'dollar' });
      }
    } else if (ch === '~') {
      out.push({ kind: 'tilde' });
    } else {
      out.push({ kind: 'char', char: ch });
    }
  }
  return out;
}

const charAt = (pieces: readonly Piece[], at: number): string | undefined => {
  const piece = pieces[at];
  return piece?.kind === 'char' ? piece.char : undefined;
};

/** The end of the name a live `$` at `at` starts, or `at + 1` when it starts none. */
function nameEnd(pieces: readonly Piece[], at: number): number {
  let end = at + 1;
  if (!NAME_START.test(charAt(pieces, end) ?? '')) return end;
  while (NAME_CHAR.test(charAt(pieces, end) ?? '')) end++;
  return end;
}

/** Whether `word` is a word the readonly-shell parser can give as `ShellRedirect.pattern`. */
function isPatternForm(word: string): boolean {
  const pieces = piecesOf(word);
  if (pieces === undefined) return false;
  let bare = false;
  for (let k = 0; k < pieces.length; k++) {
    const piece = pieces[k]!;
    if (piece.kind === 'char' && LIVE_FORBIDDEN.test(piece.char)) return false;
    if (piece.kind === 'escape' && !ESCAPED_SPECIAL.test(piece.char) && !(bare && ESCAPED_NAME.test(piece.char))) return false;
    if (piece.kind !== 'dollar') continue;
    bare = true;
    const next = pieces[k + 1];
    if (next?.kind === 'parameter' || next?.kind === 'substitution' || next?.kind === 'dollar') return false;
    const end = nameEnd(pieces, k);
    // a bare `$NAME` is kept only right before a live `{`
    if (end > k + 1 && charAt(pieces, end) !== '{') return false;
    if (end === k + 1 && DOLLAR_SPECIAL.test(charAt(pieces, k + 1) ?? '')) return false;
  }
  return true;
}

/** Whether the word holds a letter sequence from one case to the other, which bash expands to unquoted `\` and backquote characters. */
function crossesCase(word: string): boolean {
  for (const match of word.matchAll(LETTER_SEQUENCE)) {
    const upper = (c: string): boolean => c >= 'A' && c <= 'Z';
    if (upper(match[1]!) !== upper(match[2]!)) return true;
  }
  return false;
}

/** Allocates one private-use tag per distinct key, upward from `base`. */
class Tags {
  private readonly byKey = new Map<string, string>();
  readonly byTag = new Map<string, string>();
  private readonly base: number;
  private readonly size: number;
  constructor(base: number, size: number) {
    this.base = base;
    this.size = size;
  }
  tag(key: string): string {
    let tag = this.byKey.get(key);
    if (tag === undefined) {
      if (this.byKey.size >= this.size) throw new Error(`out of tags at ${this.base.toString(16)}`);
      tag = String.fromCharCode(this.base + this.byKey.size);
      this.byKey.set(key, tag);
      this.byTag.set(tag, key);
    }
    return tag;
  }
}

const escapeTags = new Tags(ESCAPE_BASE, PARAMETER_BASE - ESCAPE_BASE);
const parameterTags = new Tags(PARAMETER_BASE, VALUE_BASE - PARAMETER_BASE);
const valueTags = new Tags(VALUE_BASE, 0xf8ff - VALUE_BASE);

/**
 * The vector run's text for a word: each escape a backslash before its character's tag, each `$` form and `~` a tag of
 * its own. A leading `#` is escaped so bash reads no comment; quote removal gives the `#` back.
 */
function vectorText(pieces: readonly Piece[]): string {
  return pieces.map((piece, at) => {
    if (at === 0 && piece.kind === 'char' && piece.char === '#') return '\\#';
    switch (piece.kind) {
      case 'escape': return `\\${escapeTags.tag(piece.char)}`;
      case 'parameter': return parameterTags.tag(piece.name);
      case 'substitution': return SUBSTITUTION;
      case 'dollar': return DOLLAR;
      case 'tilde': return TILDE;
      case 'char': return piece.char;
    }
  }).join('') + SUFFIX;
}

/** A word the vector run printed, back in pattern form. */
function fromVectorRun(text: string): string {
  if (!text.endsWith(SUFFIX)) throw new Error(`bash dropped the suffix of ${JSON.stringify(text)}`);
  let out = '';
  for (const ch of text.slice(0, -SUFFIX.length)) {
    const escaped = escapeTags.byTag.get(ch);
    const parameter = parameterTags.byTag.get(ch);
    if (escaped !== undefined) out += `\\${escaped}`;
    else if (parameter !== undefined) out += `\${${parameter}}`;
    else if (ch === SUBSTITUTION) out += '$()';
    else if (ch === DOLLAR) out += '$';
    else if (ch === TILDE) out += '~';
    else if (ch === '\\' || PRIVATE_USE.test(ch)) throw new Error(`unexpected ${JSON.stringify(ch)} in ${JSON.stringify(text)}`);
    else out += ch;
  }
  return out;
}

/** The replay's text for a word: its escapes, `${NAME}` and `$` as written, `$()` a call printing a tag; undefined when bash cannot be given it as written. */
function replayText(word: string, pieces: readonly Piece[]): string | undefined {
  let out = word.startsWith('#') ? '\\' : '';
  for (const piece of pieces) {
    if (piece.kind === 'escape') {
      if (piece.char === '\n' || piece.char === '\r') return undefined;
      out += `\\${piece.char}`;
    } else if (piece.kind === 'parameter') out += `\${${piece.name}}`;
    else if (piece.kind === 'substitution') out += '$(c)';
    else if (piece.kind === 'dollar') out += '$';
    else if (piece.kind === 'tilde') out += TILDE;
    else out += piece.char;
  }
  return out;
}

/** What bash makes of a pattern-form word after brace expansion, given each variable's tag; undefined when the replay cannot model it. */
function replayed(word: string, names: Set<string>): string | undefined {
  const pieces = piecesOf(word);
  if (pieces === undefined) return undefined;
  let out = '';
  for (let k = 0; k < pieces.length; k++) {
    const piece = pieces[k]!;
    if (piece.kind === 'escape' || piece.kind === 'char') {
      out += piece.char;
    } else if (piece.kind === 'parameter') {
      if (RESERVED_NAME.test(piece.name)) return undefined;
      names.add(piece.name);
      out += valueTags.tag(piece.name);
    } else if (piece.kind === 'substitution') {
      out += SUBSTITUTION_VALUE;
    } else if (piece.kind === 'tilde') {
      out += TILDE;
    } else {
      const next = pieces[k + 1];
      if (next?.kind === 'parameter' || next?.kind === 'substitution' || next?.kind === 'dollar') return undefined;
      const end = nameEnd(pieces, k);
      if (end > k + 1) {
        const name = pieces.slice(k + 1, end).map((p) => (p.kind === 'char' ? p.char : '')).join('');
        if (RESERVED_NAME.test(name)) return undefined;
        names.add(name);
        out += valueTags.tag(name);
        k = end - 1;
      } else if (DOLLAR_EXPANDS.test(charAt(pieces, k + 1) ?? '')) {
        return undefined;
      } else {
        out += '$';
      }
    }
  }
  return out;
}

/** Runs `lines` (each `p ID WORD`) through bash; each ID's printed words. */
function runBash(header: string, lines: readonly string[]): Map<number, string[]> {
  const script = [
    'set -f +H +u',
    'shopt -u extglob nullglob failglob nocaseglob',
    'unset IFS',
    'p() { local id=$1; shift; printf \'%s\\0%s\\0\' "$id" "$#"; if [ $# -gt 0 ]; then printf \'%s\\0\' "$@"; fi; }',
    header,
    ...lines,
    '',
  ].join('\n');
  const result = spawnSync(BASH, ['--noprofile', '--norc', '-s'], {
    input: Buffer.from(script, 'utf8'),
    env: { ...process.env, LC_ALL: 'C.UTF-8' },
    maxBuffer: 1 << 30,
  });
  if (result.error !== undefined) throw result.error;
  const stderr = result.stderr.toString('utf8');
  if (stderr !== '') throw new Error(`bash wrote to stderr:\n${stderr}`);
  const fields = result.stdout.toString('utf8').split('\0');
  const out = new Map<number, string[]>();
  let at = 0;
  while (at < fields.length - 1) {
    const id = Number(fields[at]);
    const count = Number(fields[at + 1]);
    out.set(id, fields.slice(at + 2, at + 2 + count));
    at += 2 + count;
  }
  return out;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const random = mulberry32(SEED);
const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
const chance = (p: number): boolean => random() < p;

const TEXT = ['a', 'b', 'c', 'x', 'y', 'z', 'A', 'Q', 'Z', '0', '1', '2', '7', '9', '.', '..', '...', '-', '+', '/', '*', '?', '[', ']', '^', '_', '=', ':', '%', '@', '!', '#', '~', 'f.txt', '.git', 'ab', 'x1'];
const ESCAPES = ['\\,', '\\{', '\\}', '\\\\', '\\$', '\\*', '\\?', '\\[', '\\]', '\\ ', '\\\t', '\\!', '\\(', '\\)', '\\<', '\\>', "\\'", '\\"', '\\`'];
const NAME_ESCAPES = ['\\a', '\\1', '\\_', '\\Z', '\\x'];
const PARAMETERS = ['${x}', '${HOME}', '${ab}', '${a1}', '${y}', '$()'];
const AFTER_DOLLAR = [',', '}', '.', '/', '\\{', '\\,', '+', '=', ':', '%', '~', ']', '^', '[', ''];
const NAMES = ['a', 'x', 'ab', 'HO', 'y1', '_'];
const ENDPOINTS = ['0', '1', '2', '3', '5', '9', '10', '12', '-1', '-2', '-3', '+1', '+2', '01', '001', '05', '-01', '-02', '00', '-0', '+0', 'a', 'b', 'c', 'e', 'x', 'z', 'A', 'C', 'Z', 'Y', 'aa', '1a', '', '.', '9223372036854775807', '-9223372036854775808', '9223372036854775808', '2x', '1.5', 'b.', 'a.a', '0x1', '+2x', 'x1'];
const INCREMENTS = ['', '', '', '', '0', '1', '2', '3', '-1', '-2', '+2', '05', '00', 'x', '-0', '9223372036854775807', '-9223372036854775808'];
const BRACE_JUNK = ['{', '}', '{}', '}{', ',', '{,', ',}', '..', '{a', 'b}', '{.', '.}'];

const INTEGER = /^[+-]?[0-9]+$/;

/** A sequence expression, valid or not, that bash can expand without allocating more than a few dozen terms. */
function sequence(): string {
  for (;;) {
    const from = pick(ENDPOINTS);
    const to = pick(ENDPOINTS);
    const by = pick(INCREMENTS);
    if (INTEGER.test(from) && INTEGER.test(to)) {
      const step = INTEGER.test(by) ? BigInt(by) : 1n;
      const span = BigInt(from) - BigInt(to);
      const magnitude = step < 0n ? -step : step === 0n ? 1n : step;
      if ((span < 0n ? -span : span) / magnitude > MAX_SEQUENCE_TERMS) continue;
    }
    return `{${from}..${to}${by === '' ? '' : `..${by}`}}`;
  }
}

function group(depth: number): string {
  const count = 1 + Math.floor(random() * 3);
  const alternatives = Array.from({ length: count }, () => alternative(depth));
  let body = alternatives.join(chance(0.85) ? ',' : pick(['..', '.', ',,']));
  if (count === 1 && chance(0.6)) body += ',';
  return chance(0.08) ? `{${body}` : `{${body}}`;
}

function alternative(depth: number): string {
  let text = '';
  const count = Math.floor(random() * 3);
  for (let k = 0; k < count; k++) text += piece(depth);
  return text;
}

function dollarForm(depth: number): string {
  const r = random();
  if (r < 0.45) return pick(PARAMETERS);
  if (r < 0.7) return `$${pick(AFTER_DOLLAR)}`;
  const named = `$${pick(NAMES)}${group(depth + 1)}`;
  return chance(0.3) ? named + pick(NAME_ESCAPES) : named;
}

function piece(depth: number): string {
  const r = random();
  if (r < 0.26) return pick(TEXT);
  if (r < 0.48 && depth < 3) return group(depth + 1);
  if (r < 0.6) return sequence();
  if (r < 0.7) return pick(ESCAPES);
  if (r < 0.8) return dollarForm(depth);
  if (r < 0.92) return pick(BRACE_JUNK);
  return pick(TEXT) + pick(TEXT);
}

function randomWord(): string {
  for (;;) {
    let word = '';
    const count = 1 + Math.floor(random() * 4);
    for (let k = 0; k < count; k++) word += piece(0);
    if (word.includes('{') && word.length <= 60 && isPatternForm(word) && !crossesCase(word)) return word;
  }
}

function main(): void {
  if (!path.isAbsolute(BASH)) throw new Error(`BRACE_VECTORS_BASH must be an absolute path: ${BASH}`);
  const version = spawnSync(BASH, ['--version'], { encoding: 'utf8' });
  if (version.error !== undefined) throw version.error;
  console.log(version.stdout.split('\n')[0]);

  for (const word of RULE_WORDS) {
    if (!isPatternForm(word)) throw new Error(`rule word ${JSON.stringify(word)} is not in pattern form`);
    if (crossesCase(word)) throw new Error(`rule word ${JSON.stringify(word)} crosses from Z to a`);
  }
  const seen = new Set<string>();
  const candidates: { readonly word: string; readonly rule: boolean }[] = [];
  for (const word of RULE_WORDS) {
    if (!seen.has(word)) candidates.push({ word, rule: true });
    seen.add(word);
  }
  while (candidates.length < RULE_WORDS.length + CANDIDATES) {
    const word = randomWord();
    if (!seen.has(word)) candidates.push({ word, rule: false });
    seen.add(word);
  }

  const words = runBash('', candidates.map(({ word }, id) => `p ${id} ${vectorText(piecesOf(word)!)}`));
  const vectors: { word: string; expansion: string[] }[] = [];
  let randomCount = 0;
  candidates.forEach(({ word, rule }, id) => {
    const printed = words.get(id);
    if (printed === undefined) throw new Error(`bash printed nothing for ${JSON.stringify(word)}`);
    const expansion = printed.map(fromVectorRun);
    if (!rule && (randomCount >= RANDOM_WORDS || expansion.length > MAX_RANDOM_EXPANSIONS)) return;
    if (!rule) randomCount++;
    vectors.push({ word, expansion });
  });
  if (randomCount < RANDOM_WORDS) throw new Error(`only ${randomCount} random words fit`);

  // The replay gives bash each word with its escapes, variables and `$` as written, and checks the vector run's words
  // against what bash then prints: the same words once their variables, `$()` and escapes are read and empty ones dropped.
  const names = new Set<string>();
  const replays: { readonly id: number; readonly text: string; readonly expected: string[] }[] = [];
  vectors.forEach(({ word, expansion }, id) => {
    const text = replayText(word, piecesOf(word)!);
    const expected = expansion.map((expanded) => replayed(expanded, names));
    if (text === undefined || expected.some((e) => e === undefined)) return;
    replays.push({ id, text, expected: (expected as string[]).filter((e) => e !== '') });
  });
  const header = [`c() { printf '%s' '${SUBSTITUTION_VALUE}'; }`, ...[...names].map((name) => `${name}='${valueTags.tag(name)}'`)].join('\n');
  const replay = runBash(header, replays.map(({ id, text }) => `p ${id} ${text}`));
  const mismatches = replays.filter(({ id, expected }) => JSON.stringify(replay.get(id)) !== JSON.stringify(expected));
  for (const { id, text, expected } of mismatches.slice(0, 20)) {
    console.error(`replay mismatch for ${JSON.stringify(vectors[id]!.word)} (${JSON.stringify(text)}): bash ${JSON.stringify(replay.get(id))}, expected ${JSON.stringify(expected)}`);
  }
  if (mismatches.length > 0) throw new Error(`${mismatches.length} replay mismatches`);

  const json = `[\n${vectors.map((vector) => `  ${JSON.stringify(vector)}`).join(',\n')}\n]\n`;
  fs.writeFileSync(OUTPUT, json);
  const ruleCount = vectors.length - randomCount;
  console.log(`${vectors.length} vectors (${ruleCount} rule words, ${randomCount} random words), ${replays.length} replayed, ${json.length} bytes -> ${OUTPUT}`);
}

main();
