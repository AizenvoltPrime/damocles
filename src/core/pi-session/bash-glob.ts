// Bash's filename-expansion match of a path against a pattern, extglob off and no brace expansion; behavior: docs/bash-glob.md

export interface BashGlobOptions {
  /** A wildcard or bracket expression may match a segment's leading `.`, as with dotglob. */
  readonly dot?: boolean;
  /** Each letter may match in either case, as a file system that ignores case finds a literal name. */
  readonly nocase?: boolean;
  /** `C`: bytes, exactly as bash in the C locale; `UTF-8`: characters, a non-ASCII class or equivalence member taken as possible; `any`: either. */
  readonly locale?: 'C' | 'UTF-8' | 'any';
}

type Reading = 'bytes' | 'code-points' | 'utf16';

type Item =
  | { readonly kind: 'range'; readonly lo: number; readonly hi: number }
  | { readonly kind: 'class'; readonly test: (c: number) => boolean; readonly name: string }
  | { readonly kind: 'equivalence'; readonly c: number };

interface Element {
  /** The member it adds; none for an unknown class, collating symbol or equivalence class, or a range an unknown symbol starts. */
  readonly item?: Item;
  /** Its code as a range endpoint: a number, `invalid` for an unknown collating symbol, undefined where it bounds no range. */
  readonly endpoint?: number | 'invalid';
  /** The position after it. */
  readonly next: number;
}

interface Bracket {
  readonly negated: boolean;
  /** Its elements, read with ranges, up to its closing `]` or the pattern's end. */
  readonly elements: readonly Element[];
  /** The position after its closing `]`; -1 when the pattern ends first. */
  readonly close: number;
}

const BACKSLASH = 0x5c;
const OPEN = 0x5b;
const CLOSE = 0x5d;
const DOT = 0x2e;
const COLON = 0x3a;
const EQUALS = 0x3d;
const DASH = 0x2d;
const STAR = 0x2a;
const QUESTION = 0x3f;

const between = (c: number, lo: number, hi: number): boolean => c >= lo && c <= hi;
const isUpper = (c: number): boolean => between(c, 0x41, 0x5a);
const isLower = (c: number): boolean => between(c, 0x61, 0x7a);
const isDigit = (c: number): boolean => between(c, 0x30, 0x39);
const isAlpha = (c: number): boolean => isUpper(c) || isLower(c);
const isAlnum = (c: number): boolean => isAlpha(c) || isDigit(c);
const isGraph = (c: number): boolean => between(c, 0x21, 0x7e);

// The C locale's classes; a code past ASCII is in none of them.
const CLASSES: ReadonlyMap<string, (c: number) => boolean> = new Map([
  ['alnum', isAlnum],
  ['alpha', isAlpha],
  ['ascii', (c: number) => c <= 0x7f],
  ['blank', (c: number) => c === 0x20 || c === 0x09],
  ['cntrl', (c: number) => c <= 0x1f || c === 0x7f],
  ['digit', isDigit],
  ['graph', isGraph],
  ['lower', isLower],
  ['print', (c: number) => between(c, 0x20, 0x7e)],
  ['punct', (c: number) => isGraph(c) && !isAlnum(c)],
  ['space', (c: number) => c === 0x20 || between(c, 0x09, 0x0d)],
  ['upper', isUpper],
  ['word', (c: number) => isAlnum(c) || c === 0x5f],
  ['xdigit', (c: number) => isDigit(c) || between(c, 0x41, 0x46) || between(c, 0x61, 0x66)],
]);

// The collating-symbol names bash accepts besides a single character: POSIX's portable character set names, as probed.
const CONTROL_NAMES = ['NUL', 'SOH', 'STX', 'ETX', 'EOT', 'ENQ', 'ACK', 'alert', 'backspace', 'tab', 'newline', 'vertical-tab', 'form-feed', 'carriage-return', 'SO', 'SI',
  'DLE', 'DC1', 'DC2', 'DC3', 'DC4', 'NAK', 'SYN', 'ETB', 'CAN', 'EM', 'SUB', 'ESC', 'IS4', 'IS3', 'IS2', 'IS1'];
const NAMED: Record<string, string> = {
  space: ' ', 'exclamation-mark': '!', 'quotation-mark': '"', 'number-sign': '#', 'dollar-sign': '$', 'percent-sign': '%', ampersand: '&',
  apostrophe: "'", 'left-parenthesis': '(', 'right-parenthesis': ')', asterisk: '*', 'plus-sign': '+', comma: ',', hyphen: '-', 'hyphen-minus': '-',
  period: '.', 'full-stop': '.', slash: '/', solidus: '/', zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7',
  eight: '8', nine: '9', colon: ':', semicolon: ';', 'less-than-sign': '<', 'equals-sign': '=', 'greater-than-sign': '>', 'question-mark': '?',
  'commercial-at': '@', 'left-square-bracket': '[', backslash: '\\', 'reverse-solidus': '\\', 'right-square-bracket': ']', circumflex: '^',
  'circumflex-accent': '^', underscore: '_', 'grave-accent': '`', 'left-brace': '{', 'left-curly-bracket': '{', 'vertical-line': '|',
  'right-brace': '}', 'right-curly-bracket': '}', tilde: '~', DEL: '\x7f', BS: '\b', HT: '\t', LF: '\n', VT: '\v', FF: '\f', CR: '\r', FS: '\x1c',
  GS: '\x1d', RS: '\x1e', US: '\x1f',
};
const COLLATING_NAMES: ReadonlyMap<string, number> = new Map([
  ...CONTROL_NAMES.map((name, code) => [name, code] as const),
  ...Object.entries(NAMED).map(([name, c]) => [name, c.charCodeAt(0)] as const),
]);

const isAscii = (text: string): boolean => {
  for (let k = 0; k < text.length; k++) if (text.charCodeAt(k) > 0x7f) return false;
  return true;
};
const textOf = (units: readonly number[]): string => (units.every((c) => c <= 0x7f) ? String.fromCharCode(...units) : '');

/** The text bash compares in a reading: UTF-8 bytes, code points, or Cygwin's 16-bit wide characters. */
function unitsOf(text: string, reading: Reading): number[] {
  if (reading === 'bytes') return [...new TextEncoder().encode(text)];
  if (reading === 'utf16') return Array.from({ length: text.length }, (_, k) => text.charCodeAt(k));
  return Array.from(text, (c) => c.codePointAt(0)!);
}

const literal = (c: number, next: number): Element => ({ item: { kind: 'range', lo: c, hi: c }, endpoint: c, next });

/** Where `mark` `]` starts at or after `from`, searched as raw text; -1 when it does not follow, or when `stopAtClose` and a `]` comes first. */
function symbolEnd(u: readonly number[], from: number, end: number, mark: number, stopAtClose: boolean): number {
  for (let k = from; k + 1 < end; k++) {
    if (u[k] === mark && u[k + 1] === CLOSE) return k;
    if (stopAtClose && u[k] === CLOSE) return -1;
  }
  return -1;
}

/** A `[:name:]` class at `at`: its name with escapes removed, ended by a `:` (escaped or not) right before a plain `]`; any other `]` ends it unread. */
function classAt(u: readonly number[], at: number, end: number): Element | undefined {
  const name: number[] = [];
  for (let q = at + 2; q < end;) {
    let c = u[q]!;
    if (c === CLOSE) return undefined;
    if (c === BACKSLASH) {
      if (q + 1 >= end || u[q + 1] === CLOSE) return undefined;
      c = u[q + 1]!;
      q += 2;
    } else q += 1;
    if (c === COLON && q < end && u[q] === CLOSE) {
      const text = textOf(name);
      const test = CLASSES.get(text);
      return test === undefined ? { next: q + 1 } : { item: { kind: 'class', test, name: text }, next: q + 1 };
    }
    name.push(c);
  }
  return undefined;
}

/** One element of a bracket expression at `at`; `ending`: it is a range's end, where `[:` and `[=` are a plain `[`. */
function elementAt(u: readonly number[], at: number, end: number, ending: boolean): Element {
  const c = u[at]!;
  if (c === OPEN && at + 1 < end) {
    const kind = u[at + 1];
    if (kind === DOT) {
      const close = symbolEnd(u, at + 2, end, DOT, false);
      if (close >= 0) {
        const name = u.slice(at + 2, close);
        const code = name.length === 1 ? name[0] : COLLATING_NAMES.get(textOf(name));
        return code === undefined ? { endpoint: 'invalid', next: close + 2 } : literal(code, close + 2);
      }
    } else if (kind === COLON && !ending) {
      const found = classAt(u, at, end);
      if (found !== undefined) return found;
    } else if (kind === EQUALS && !ending) {
      const close = symbolEnd(u, at + 2, end, EQUALS, true);
      if (close >= 0) return close === at + 3 ? { item: { kind: 'equivalence', c: u[at + 2]! }, next: close + 2 } : { next: close + 2 };
    }
    return literal(OPEN, at + 1);
  }
  if (c === BACKSLASH && at + 1 < end) return literal(u[at + 1]!, at + 2);
  return literal(c, at + 1);
}

/** The bracket expression whose `[` is at `at`. */
function bracketAt(u: readonly number[], at: number, end: number): Bracket {
  let p = at + 1;
  const negated = p < end && (u[p] === 0x21 || u[p] === 0x5e);
  if (negated) p++;
  const elements: Element[] = [];
  for (let first = true; ; first = false) {
    if (p >= end) return { negated, elements, close: -1 };
    if (u[p] === CLOSE && !first) return { negated, elements, close: p + 1 };
    const element = elementAt(u, p, end, false);
    p = element.next;
    if (element.endpoint !== undefined && p + 1 < end && u[p] === DASH && u[p + 1] !== CLOSE) {
      const last = elementAt(u, p + 1, end, true);
      p = last.next;
      // an unknown collating symbol ends a range at the last code, and starts one that holds nothing
      const hi = last.endpoint === 'invalid' ? Infinity : last.endpoint!;
      elements.push(element.endpoint === 'invalid' ? { next: p } : { item: { kind: 'range', lo: element.endpoint, hi }, next: p });
    } else elements.push(element);
  }
}

/** After a member that holds the character, bash finds the `]` reading elements without ranges; -1 when none closes the expression. */
function skipToClose(u: readonly number[], from: number, end: number): number {
  for (let p = from; p < end;) {
    if (u[p] === CLOSE) return p + 1;
    p = elementAt(u, p, end, false).next;
  }
  return -1;
}

/** Whether `item` holds `c`; undefined where a UTF-8 locale decides it and the reading cannot. */
function holds(item: Item, c: number, reading: Reading): boolean | undefined {
  if (item.kind === 'range') return c >= item.lo && c <= item.hi;
  if (item.kind === 'class') return c <= 0x7f ? item.test(c) : reading === 'bytes' || item.name === 'ascii' ? false : undefined;
  if (c === item.c) return true;
  // the locale's collation decides: Cygwin's C locale joins `a`, `A` and Latin-1's accented bytes, glibc's C locale does not
  if (c > 0x7f || item.c > 0x7f) return undefined;
  return isAlpha(c) && (c | 0x20) === (item.c | 0x20) ? undefined : false;
}

/**
 * The positions `c` may move the match to from the bracket expression's `[` at `at`. Whether the `[` is literal depends on
 * `c`: it is where the scan for `c` meets the pattern's end, through its members or through the skip after one that holds it.
 */
function bracketSteps(u: readonly number[], at: number, bracket: Bracket, c: number, reading: Reading): number[] {
  const steps: number[] = [];
  const unclosed = (): void => {
    if (c === OPEN) steps.push(at + 1);
  };
  for (const element of bracket.elements) {
    const held = element.item === undefined ? false : holds(element.item, c, reading);
    if (held === false) continue;
    const close = skipToClose(u, element.next, u.length);
    if (close < 0) unclosed();
    else if (!bracket.negated) steps.push(close);
    if (held === true) return steps;
  }
  // no member surely holds it: a negated expression matches, and one a member may hold may also not
  if (bracket.close < 0) unclosed();
  else if (bracket.negated) steps.push(bracket.close);
  return steps;
}

/** The codes `c` may stand for when each letter may match in either case. */
function cases(c: number, reading: Reading): number[] {
  if (isAlpha(c)) return [c, c ^ 0x20];
  if (c <= 0x7f || reading === 'bytes') return [c];
  const text = String.fromCodePoint(c);
  const variants = new Set([c]);
  for (const other of [text.toLowerCase(), text.toUpperCase()]) {
    const units = unitsOf(other, reading);
    if (units.length === 1) variants.add(units[0]!);
  }
  return [...variants];
}

/** One path segment's pattern, compiled for one reading. */
class Segment {
  private readonly u: readonly number[];
  private readonly brackets = new Map<number, Bracket>();
  /** Stars bash never matches through: a run of `*` and `?` right before a lone trailing `\`. */
  private readonly deadStars = new Set<number>();
  private readonly reading: Reading;

  constructor(pattern: string, reading: Reading) {
    this.reading = reading;
    const u = (this.u = unitsOf(pattern, reading));
    const escaped = new Set<number>();
    let k = 0;
    while (k < u.length - 1) {
      if (u[k] === BACKSLASH) escaped.add(++k);
      k++;
    }
    if (k === u.length - 1 && u[k] === BACKSLASH) {
      for (let p = k - 1; p >= 0 && (u[p] === STAR || u[p] === QUESTION) && !escaped.has(p); p--) if (u[p] === STAR) this.deadStars.add(p);
    }
  }

  private bracket(at: number): Bracket {
    let bracket = this.brackets.get(at);
    if (bracket === undefined) this.brackets.set(at, (bracket = bracketAt(this.u, at, this.u.length)));
    return bracket;
  }

  /** `states` with every position a live `*` may match nothing at. */
  private closure(states: Set<number>): Set<number> {
    for (const p of states) {
      if (this.u[p] === STAR) {
        if (this.deadStars.has(p)) states.delete(p);
        else states.add(p + 1);
      }
    }
    return states;
  }

  private step(p: number, c: number, into: Set<number>): void {
    const u = this.u;
    const at = u[p]!;
    if (at === STAR) into.add(p);
    else if (at === QUESTION) into.add(p + 1);
    else if (at === OPEN) for (const next of bracketSteps(u, p, this.bracket(p), c, this.reading)) into.add(next);
    else if (at === BACKSLASH && p + 1 < u.length) {
      if (c === u[p + 1]) into.add(p + 2);
    } else if (c === at) into.add(p + 1);
  }

  /** NFA simulation: each name unit steps every live position once, so time is linear in the name's length. */
  matches(name: readonly number[], options: BashGlobOptions): boolean {
    const u = this.u;
    if (!options.dot && name[0] === DOT && u[0] !== DOT && !(u[0] === BACKSLASH && u[1] === DOT)) return false;
    let states = this.closure(new Set([0]));
    for (const c of name) {
      const next = new Set<number>();
      for (const p of states) {
        if (p >= u.length) continue;
        for (const variant of options.nocase ? cases(c, this.reading) : [c]) this.step(p, variant, next);
      }
      states = this.closure(next);
      if (states.size === 0) return false;
    }
    return states.has(u.length);
  }
}

/** A pattern's path segments: split at each `/`, an escaped one included, as bash splits a pattern before reading its brackets. */
function patternSegments(pattern: string): string[] {
  const segments: string[] = [];
  let current = '';
  for (let k = 0; k < pattern.length; k++) {
    const c = pattern[k]!;
    if (c === '\\' && pattern[k + 1] === '/') continue;
    if (c === '/') {
      segments.push(current);
      current = '';
    } else if (c === '\\' && k + 1 < pattern.length) current += c + pattern[++k]!;
    else current += c;
  }
  segments.push(current);
  return segments;
}

// Cygwin's (Git Bash's) wide characters are UTF-16 code units.
const WIDE: Reading = process.platform === 'win32' ? 'utf16' : 'code-points';

/** A matcher of paths against `pattern`: each `/` matched only by a `/`, each segment matched apart. */
export function bashGlob(pattern: string, options: BashGlobOptions = {}): (path: string) => boolean {
  const readings: Reading[] = options.locale === 'UTF-8' ? [WIDE] : options.locale === 'any' ? ['bytes', WIDE] : ['bytes'];
  const segments = patternSegments(pattern);
  const compiled = new Map<Reading, Segment[]>();
  const segmentsFor = (reading: Reading): Segment[] => {
    let found = compiled.get(reading);
    if (found === undefined) compiled.set(reading, (found = segments.map((segment) => new Segment(segment, reading))));
    return found;
  };
  const asciiPattern = isAscii(pattern);
  return (path) => {
    const names = path.split('/');
    if (names.length !== segments.length) return false;
    // ASCII text reads the same in every locale
    const used = asciiPattern && isAscii(path) ? readings.slice(0, 1) : readings;
    return used.some((reading) => {
      const compiledSegments = segmentsFor(reading);
      return names.every((name, k) => compiledSegments[k]!.matches(unitsOf(name, reading), options));
    });
  };
}

export function bashGlobMatch(pattern: string, path: string, options: BashGlobOptions = {}): boolean {
  return bashGlob(pattern, options)(path);
}
