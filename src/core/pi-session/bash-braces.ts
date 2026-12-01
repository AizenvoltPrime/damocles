// Bash's brace expansion of one pattern-form word, and a glob covering the words it makes; behavior: docs/bash-brace-expansion.md

const INT64_MAX = (1n << 63n) - 1n;
const INT64_MIN = -(1n << 63n);
// The most elements a JavaScript array holds, so the largest limit `braceExpansion` can honor.
const MAX_ARRAY = 2 ** 32 - 1;
const SEQUENCE = /([+-]?[0-9]+|[A-Za-z])\.\.([+-]?[0-9]+|[A-Za-z])(?:\.\.([+-]?[0-9]+))?/y;
const PADDED = /^-?0[0-9]/;
// Characters no output of a covered expression may hold (section 11.2, rule 1).
const COVER_UNSAFE = /[/~$\\*?[\]`]/;

interface Sequence {
  readonly first: bigint;
  /** Signed: the direction from the first endpoint toward the last. */
  readonly step: bigint;
  readonly count: bigint;
  /** Zero padding width; 0 for none. */
  readonly width: number;
  readonly letters: boolean;
  readonly mixedCase: boolean;
}

interface Measure {
  count: number;
  empty: boolean;
  dot: boolean;
  unsafe: boolean;
}

/** A text (section 3): literals.length === exprs.length + 1, alternating around its expressions. */
interface Text extends Measure {
  readonly literals: string[];
  readonly exprs: Expr[];
  words?: string[];
}

interface Expr extends Measure {
  /** The opening `{` and the position after the closing `}`. */
  readonly start: number;
  readonly end: number;
  readonly alternatives?: readonly Text[];
  readonly sequence?: Sequence;
}

/**
 * `first*`: the first token of a kind on the depth-1 walk from a token start (a live `{` steps past its matching `}`), or
 * `none`. Valid for every text, because a text never splits a matched pair it holds both ends of.
 */
interface Scan {
  readonly word: string;
  readonly none: number;
  readonly live: Uint8Array;
  readonly nextOpen: Int32Array;
  readonly nextDots: Int32Array;
  readonly firstEvent: Int32Array;
  readonly firstClose: Int32Array;
  readonly firstComma: Int32Array;
}

interface Tree {
  readonly scan: Scan;
  /** Every text, each after the text holding it. */
  readonly texts: readonly Text[];
  readonly mixedCase: boolean;
}

const isDigit = (c: string | undefined): boolean => c !== undefined && c >= '0' && c <= '9';
const isUpper = (c: string | undefined): boolean => c !== undefined && c >= 'A' && c <= 'Z';
const isLetter = (c: string | undefined): boolean => isUpper(c) || (c !== undefined && c >= 'a' && c <= 'z');
const isNameChar = (c: string | undefined): boolean => isLetter(c) || isDigit(c) || c === '_';
const abs = (v: bigint): bigint => (v < 0n ? -v : v);

/** The end of the protected unit a `$` at `at` starts (section 3); an unterminated one runs to the end (section 8.6). */
function unitEnd(word: string, at: number): number {
  const open = word[at + 1];
  const close = open === '{' ? '}' : ')';
  let depth = 0;
  for (let k = at + 1; k < word.length; k++) {
    const c = word[k];
    if (c === '\\') k++;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return k + 1;
  }
  return word.length;
}

function scanWord(word: string): Scan {
  const n = word.length;
  const none = n + 1;
  const live = new Uint8Array(n + 1);
  const tokenEnd = new Int32Array(n);
  const starts: number[] = [];
  for (let p = 0; p < n; ) {
    starts.push(p);
    const c = word[p];
    let end = p + 1;
    if (c === '\\') end = Math.min(p + 2, n);
    else if (c === '$' && (word[p + 1] === '{' || word[p + 1] === '(')) end = unitEnd(word, p);
    else live[p] = 1;
    tokenEnd[p] = end;
    p = end;
  }
  const match = new Int32Array(n).fill(none);
  const open: number[] = [];
  for (const p of starts) {
    if (live[p] === 0) continue;
    if (word[p] === '{') open.push(p);
    else if (word[p] === '}' && open.length > 0) match[open.pop()!] = p;
  }
  const firstEvent = new Int32Array(n + 1).fill(none);
  const firstClose = new Int32Array(n + 1).fill(none);
  const firstComma = new Int32Array(n + 1).fill(none);
  for (let k = starts.length - 1; k >= 0; k--) {
    const p = starts[k]!;
    const c = word[p];
    const isLive = live[p] === 1;
    const next = isLive && c === '{' ? (match[p] === none ? none : match[p]! + 1) : tokenEnd[p]!;
    const follow = (table: Int32Array): number => (next === none ? none : table[next]!);
    const comma = isLive && c === ',';
    // a `..` sets dots seen only when some character other than `}` follows it (section 4.2)
    const dots = isLive && c === '.' && live[p + 1] === 1 && word[p + 1] === '.' && p + 2 < n && word[p + 2] !== '}';
    firstComma[p] = comma ? p : follow(firstComma);
    firstEvent[p] = comma || dots ? p : follow(firstEvent);
    firstClose[p] = isLive && c === '}' ? p : follow(firstClose);
  }
  const nextOpen = new Int32Array(n + 1).fill(none);
  const nextDots = new Int32Array(n + 1).fill(none);
  for (let p = n - 1; p >= 0; p--) {
    nextOpen[p] = live[p] === 1 && word[p] === '{' ? p : nextOpen[p + 1]!;
    nextDots[p] = word[p] === '.' && word[p + 1] === '.' ? p : nextDots[p + 1]!;
  }
  return { word, none, live, nextOpen, nextDots, firstEvent, firstClose, firstComma };
}

/** The body `word[from, to)` as a valid sequence (section 6), or undefined. */
function sequenceOf(word: string, from: number, to: number): Sequence | undefined {
  SEQUENCE.lastIndex = from;
  const match = SEQUENCE.exec(word);
  if (match === null || SEQUENCE.lastIndex !== to) return undefined;
  const [, low = '', high = '', by] = match;
  const letters = isLetter(low);
  if (letters !== isLetter(high)) return undefined;
  let step = by === undefined ? 1n : abs(BigInt(by));
  if (step > INT64_MAX) return undefined;
  if (step === 0n) step = 1n;
  const first = letters ? BigInt(low.charCodeAt(0)) : BigInt(low);
  const last = letters ? BigInt(high.charCodeAt(0)) : BigInt(high);
  const span = abs(last - first);
  if (first < INT64_MIN || first > INT64_MAX || last < INT64_MIN || last > INT64_MAX || span > INT64_MAX) return undefined;
  return {
    first,
    step: last >= first ? step : -step,
    count: span / step + 1n,
    width: !letters && (PADDED.test(low) || PADDED.test(high)) ? Math.max(low.length, high.length) : 0,
    letters,
    mixedCase: letters && isUpper(low) !== isUpper(high),
  };
}

function startsNumber(word: string, at: number, to: number): boolean {
  const digit = word[at] === '+' || word[at] === '-' ? at + 1 : at;
  return digit < to && isDigit(word[digit]);
}

/** Section 4.3, for a body `word[from, to)` that has dots seen. */
function sequenceLike(scan: Scan, from: number, to: number): boolean {
  const word = scan.word;
  const rest = scan.nextDots[from]! + 2;
  if (startsNumber(word, from, to) && startsNumber(word, rest, to)) return true;
  return isLetter(word[from]) && word[from + 1] === '.' && rest < to && isLetter(word[rest]) && (rest + 1 === to || word[rest + 1] === '.');
}

const newText = (): Text => ({ literals: [], exprs: [], count: 1, empty: false, dot: false, unsafe: false });

/** Splits the word into texts and expressions (sections 4, 5 and 7) with a work list, so nesting never deepens the stack. */
function parse(word: string): Tree {
  const scan = scanWord(word);
  const { none } = scan;
  const root = newText();
  const texts: Text[] = [root];
  const work: Array<[Text, number, number]> = [[root, 0, word.length]];
  let mixedCase = false;
  while (work.length > 0) {
    const [text, start, end] = work.pop()!;
    const restart = (at: number): number => (at + 1 < end && word[at] === '{' && word[at + 1] === '}' ? at + 2 : at);
    let literalStart = start;
    let at = restart(start);
    for (;;) {
      const open = scan.nextOpen[at]!;
      if (open >= end) break;
      const body = open + 1;
      const event = scan.firstEvent[body]!;
      const close = event < end ? scan.firstClose[event]! : none;
      if (close >= end) {
        at = body;
        continue;
      }
      let expr: Expr;
      if (scan.firstComma[body]! < close) {
        const alternatives: Text[] = [];
        for (let from = body, comma = scan.firstComma[body]!; ; from = comma + 1, comma = scan.firstComma[comma + 1]!) {
          const alternative = newText();
          alternatives.push(alternative);
          texts.push(alternative);
          work.push([alternative, from, Math.min(comma, close)]);
          if (comma >= close) break;
        }
        expr = { start: open, end: close + 1, alternatives, count: 0, empty: false, dot: false, unsafe: false };
      } else {
        const sequence = sequenceOf(word, body, close);
        if (sequence === undefined) {
          at = sequenceLike(scan, body, close) ? restart(close + 1) : body;
          continue;
        }
        mixedCase ||= sequence.mixedCase;
        expr = { start: open, end: close + 1, sequence, count: 0, empty: false, dot: false, unsafe: false };
      }
      text.literals.push(word.slice(literalStart, open));
      text.exprs.push(expr);
      literalStart = close + 1;
      at = restart(close + 1);
    }
    text.literals.push(word.slice(literalStart, end));
  }
  return { scan, texts, mixedCase };
}

/** Counts (section 9.1, saturating at `cap`) and the cover facts of section 11.2, children before parents. */
function measure(texts: readonly Text[], cap: number): void {
  for (let k = texts.length - 1; k >= 0; k--) {
    const text = texts[k]!;
    text.count = 1;
    text.empty = text.literals.every((literal) => literal === '');
    text.dot = text.literals.some((literal) => literal.includes('.'));
    text.unsafe = text.literals.some((literal) => COVER_UNSAFE.test(literal));
    for (const expr of text.exprs) {
      if (expr.sequence !== undefined) {
        expr.count = expr.sequence.count >= BigInt(cap) ? cap : Number(expr.sequence.count);
      } else {
        for (const alternative of expr.alternatives!) {
          expr.count = Math.min(expr.count + alternative.count, cap);
          expr.empty ||= alternative.empty;
          expr.dot ||= alternative.dot;
          expr.unsafe ||= alternative.unsafe;
        }
      }
      text.count = Math.min(text.count * expr.count, cap);
      text.empty &&= expr.empty;
      text.dot ||= expr.dot;
      text.unsafe ||= expr.unsafe;
    }
  }
}

function terms(sequence: Sequence): string[] {
  const out: string[] = [];
  let value = sequence.first;
  for (let k = Number(sequence.count); k > 0; k--, value += sequence.step) {
    if (sequence.letters) out.push(String.fromCharCode(Number(value)));
    else if (value < 0n) out.push(`-${(-value).toString().padStart(sequence.width - 1, '0')}`);
    else out.push(value.toString().padStart(sequence.width, '0'));
  }
  return out;
}

/** Each text's words (section 7), children before parents; a child's words are dropped once its parent has them. */
function generate(texts: readonly Text[]): string[] {
  for (let k = texts.length - 1; k >= 0; k--) {
    const text = texts[k]!;
    let words = [text.literals[0]!];
    text.exprs.forEach((expr, at) => {
      const middles = expr.sequence !== undefined ? terms(expr.sequence) : expr.alternatives!.flatMap((alternative) => alternative.words!);
      for (const alternative of expr.alternatives ?? []) delete alternative.words;
      const literal = text.literals[at + 1]!;
      const next: string[] = [];
      for (const word of words) for (const middle of middles) next.push(word + middle + literal);
      words = next;
    });
    text.words = words;
  }
  return texts[0]!.words!;
}

export function braceExpansion(word: string, limit: number): string[] | undefined {
  if (!(limit >= 1)) return undefined;
  const ceiling = Math.min(Math.floor(limit), MAX_ARRAY);
  const tree = parse(word);
  measure(tree.texts, ceiling + 1);
  if (tree.mixedCase || tree.texts[0]!.count > ceiling) return undefined;
  return generate(tree.texts);
}

export function braceCover(word: string): { readonly cover: string; readonly dot: boolean } | undefined {
  const tree = parse(word);
  if (tree.mixedCase) return undefined;
  measure(tree.texts, 1);
  const { live } = tree.scan;
  const root = tree.texts[0]!;
  const n = word.length;
  const nextSlash = new Int32Array(n + 1).fill(n);
  const nextBrace = new Int32Array(n + 1).fill(n);
  const nextNonDot = new Int32Array(n + 1).fill(n);
  for (let p = n - 1; p >= 0; p--) {
    nextSlash[p] = word[p] === '/' ? p : nextSlash[p + 1]!;
    nextBrace[p] = word[p] === '{' ? p : nextBrace[p + 1]!;
    nextNonDot[p] = word[p] !== '.' ? p : nextNonDot[p + 1]!;
  }
  // the live `[` and `]` in word[0, p), and where the path segment holding position p starts
  const brackets = new Int32Array(n + 1);
  const segmentStart = new Int32Array(n + 1);
  for (let p = 0; p < n; p++) {
    brackets[p + 1] = brackets[p]! + (live[p] === 1 && (word[p] === '[' || word[p] === ']') ? 1 : 0);
    segmentStart[p + 1] = word[p] === '/' ? p + 1 : segmentStart[p]!;
  }
  // what the cover's last path segment so far holds: only `*`, or only `.` and `*`
  let onlyStars = true;
  let onlyDotsAndStars = true;
  const append = (literal: string): void => {
    const slash = literal.lastIndexOf('/');
    if (slash >= 0) onlyStars = onlyDotsAndStars = true;
    for (const c of literal.slice(slash + 1)) {
      if (c !== '*') onlyStars = false;
      if (c !== '*' && c !== '.') onlyDotsAndStars = false;
    }
  };
  let cover = root.literals[0]!;
  append(cover);
  let dot = false;
  for (const [at, expr] of root.exprs.entries()) {
    if (expr.unsafe) return undefined;
    const literalStart = at === 0 ? 0 : root.exprs[at - 1]!.end;
    let name = expr.start;
    while (name > literalStart && live[name - 1] === 1 && isNameChar(word[name - 1])) name--;
    if (name > literalStart && live[name - 1] === 1 && word[name - 1] === '$' && (name === expr.start || !isDigit(word[name]))) return undefined;
    const afterEnd = nextSlash[expr.end]!;
    // section 11.2, rule 5
    if (brackets[expr.start]! > brackets[segmentStart[expr.start]!]! || brackets[afterEnd]! > brackets[expr.end]!) return undefined;
    const segmentMayVanish = nextBrace[expr.end]! < afterEnd || nextNonDot[expr.end]! >= afterEnd;
    if (onlyDotsAndStars && segmentMayVanish && (expr.dot || expr.empty)) return undefined;
    if (onlyStars && (expr.dot || (expr.empty && word[expr.end] === '.'))) dot = true;
    const literal = root.literals[at + 1]!;
    cover += `*${literal}`;
    append(literal);
  }
  return { cover, dot };
}
