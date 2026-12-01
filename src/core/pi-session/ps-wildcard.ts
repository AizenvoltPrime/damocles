// PowerShell's wildcard match of a name against a pattern, as `-like` and the FileSystem provider's `-Path` read it; behavior: docs/powershell-wildcards.md

type Element =
  | { readonly kind: 'star' }
  | { readonly kind: 'any' }
  | { readonly kind: 'char'; readonly c: number }
  | { readonly kind: 'set'; readonly chars: ReadonlySet<number>; readonly ranges: ReadonlyArray<readonly [number, number]> };

const BACKTICK = 0x60;
const OPEN = 0x5b;
const CLOSE = 0x5d;
const DASH = 0x2d;
const STAR = 0x2a;
const QUESTION = 0x3f;

// A UTF-16 unit's lower case form (the first unit of a longer one: `İ` is `i`) and its single-unit upper case form.
const lowerKey = (c: number): number => String.fromCharCode(c).toLowerCase().charCodeAt(0);
const upperKey = (c: number): number => {
  const upper = String.fromCharCode(c).toUpperCase();
  return upper.length === 1 ? upper.charCodeAt(0) : c;
};

let byKey: { readonly lower: Map<number, number[]>; readonly upper: Map<number, number[]> } | undefined;
const caseClasses = new Map<number, readonly number[]>();

/** The units that equal `c` ignoring case: those sharing its lower or its upper case form, `c` included. */
function caseClass(c: number): readonly number[] {
  let known = caseClasses.get(c);
  if (known !== undefined) return known;
  if (byKey === undefined) {
    const lower = new Map<number, number[]>();
    const upper = new Map<number, number[]>();
    for (let x = 0; x <= 0xffff; x++) {
      for (const [map, key] of [[lower, lowerKey(x)], [upper, upperKey(x)]] as const) {
        if (key === x) continue;
        const list = map.get(key) ?? [key];
        list.push(x);
        map.set(key, list);
      }
    }
    byKey = { lower, upper };
  }
  known = [...new Set([c, ...(byKey.lower.get(lowerKey(c)) ?? []), ...(byKey.upper.get(upperKey(c)) ?? [])])];
  caseClasses.set(c, known);
  return known;
}

/** The pattern's elements; undefined for a pattern PowerShell refuses: a `[` with no closing `]`, or a bad range. */
function parse(pattern: string): Element[] | undefined {
  const elements: Element[] = [];
  const at = (k: number): number => pattern.charCodeAt(k);
  for (let k = 0; k < pattern.length;) {
    const c = at(k);
    if (c === BACKTICK) {
      // a lone trailing backtick is a literal backtick
      elements.push({ kind: 'char', c: k + 1 < pattern.length ? at(k + 1) : BACKTICK });
      k += 2;
    } else if (c === STAR) {
      if (elements.at(-1)?.kind !== 'star') elements.push({ kind: 'star' });
      k++;
    } else if (c === QUESTION) {
      elements.push({ kind: 'any' });
      k++;
    } else if (c === OPEN) {
      const chars = new Set<number>();
      const ranges: Array<readonly [number, number]> = [];
      let j = k + 1;
      // a `]` right after `[` is a member; a backtick escapes the next character, `]` included
      for (let first = true; ; first = false) {
        if (j >= pattern.length) return undefined;
        if (at(j) === CLOSE && !first) break;
        let lo = at(j);
        if (lo === BACKTICK && j + 1 < pattern.length) lo = at(++j);
        j++;
        // `x-y` is a range unless `]` follows the `-`; any other `-` is a member
        if (at(j) === DASH && j + 1 < pattern.length && at(j + 1) !== CLOSE) {
          let hi = at(j + 1);
          j += 2;
          if (hi === BACKTICK && j < pattern.length) hi = at(j++);
          // PowerShell refuses a `[`, escaped or not, that ends a range
          if (hi < lo || hi === OPEN) return undefined;
          ranges.push([lo, hi]);
        } else {
          for (const member of caseClass(lo)) chars.add(member);
        }
      }
      elements.push({ kind: 'set', chars, ranges });
      k = j + 1;
    } else {
      elements.push({ kind: 'char', c });
      k++;
    }
  }
  return elements;
}

/** Whether an element other than `*` takes a name character, given as its `caseClass`; a range's bounds are compared as written. */
function holds(element: Exclude<Element, { kind: 'star' }>, unit: number, same: readonly number[]): boolean {
  if (element.kind === 'any') return true;
  if (element.kind === 'char') return same.includes(element.c);
  return element.chars.has(unit) || same.some((c) => element.ranges.some(([lo, hi]) => c >= lo && c <= hi));
}

/**
 * PowerShell's `-like` match ignoring case: `*`, `?` (one UTF-16 unit), `[...]` sets and ranges, backtick escapes, nothing
 * special about `/`, `\` or a leading dot. A pattern PowerShell refuses matches nothing. Linear in the name's length, per
 * pattern element. `optionalAny`: `?` may also match nothing, as about_Wildcards says it does for files.
 */
export function psWildcard(pattern: string, { optionalAny = false }: { readonly optionalAny?: boolean } = {}): (name: string) => boolean {
  // a lone backtick as the whole pattern matches only the empty name; a trailing one after anything else is literal
  if (pattern === '`') return (name) => name === '';
  const elements = parse(pattern);
  if (elements === undefined) return () => false;
  const n = elements.length;
  const close = (live: boolean[]): void => {
    for (let k = 0; k < n; k++) if (live[k] && (elements[k]!.kind === 'star' || (optionalAny && elements[k]!.kind === 'any'))) live[k + 1] = true;
  };
  return (name) => {
    let live = new Array<boolean>(n + 1).fill(false);
    live[0] = true;
    close(live);
    for (let i = 0; i < name.length; i++) {
      const unit = name.charCodeAt(i);
      const same = caseClass(unit);
      const next = new Array<boolean>(n + 1).fill(false);
      let any = false;
      for (let k = 0; k < n; k++) {
        if (!live[k]) continue;
        const element = elements[k]!;
        if (element.kind === 'star') next[k] = true;
        else if (holds(element, unit, same)) next[k + 1] = true;
        else continue;
        any = true;
      }
      if (!any) return false;
      close(next);
      live = next;
    }
    return live[n] === true;
  };
}

/** Whether a `-Path` holds a wildcard the provider expands: a `*`, `?`, `[` or `]` no backtick escapes (`WildcardPattern.ContainsWildcardCharacters`). */
export function psHasWildcard(path: string): boolean {
  for (let k = 0; k < path.length; k++) {
    if (path[k] === '`') k++;
    else if ('*?[]'.includes(path[k]!)) return true;
  }
  return false;
}

/** `WildcardPattern.Unescape`: a backtick before a backtick, `*`, `?`, `[` or `]` is dropped, any other kept. */
function unescaped(text: string): string {
  let out = '';
  for (let k = 0; k < text.length; k++) out += text[k] === '`' && k + 1 < text.length && '`*?[]'.includes(text[k + 1]!) ? text[++k] : text[k];
  return out;
}

/** LocationGlobber's `ConvertMshEscapeToRegexEscape`: a doubled backtick is one, which escapes in the pattern after it; any other backtick a backslash. */
function backslashed(text: string): string {
  let out = '';
  for (let k = 0; k < text.length; k++) {
    if (text[k] !== '`') out += text[k];
    else if (text[k + 1] === '`') out += text[++k];
    else out += '\\';
  }
  return out;
}

/** A `-like` pattern that matches `literal` alone, in any case. */
const literalName = (literal: string): ((name: string) => boolean) => psWildcard(literal.replace(/[`*?[\]]/g, '`$&'));

/**
 * Whether the FileSystem provider of pwsh 7 or Windows PowerShell 5.1 may give `name` for a segment of a `-Path` whose whole path
 * holds a wildcard (`wildcardPath`) or not, read as docs/powershell-wildcards.md "Backticks" and "Literal reading" say.
 */
export function psPathSegment(segment: string, { wildcardPath = psHasWildcard(segment), last = true }: { readonly wildcardPath?: boolean; readonly last?: boolean } = {}): (name: string) => boolean {
  const names = new Set([segment, segment.replace(/[. ]+$/, '')]);
  const matchers: Array<(name: string) => boolean> = [];
  if (wildcardPath && (last || psHasWildcard(segment))) {
    matchers.push(psWildcard(backslashed(segment), { optionalAny: true }));
  } else {
    const once = unescaped(segment);
    for (const name of [once, unescaped(once)]) names.add(name).add(name.replace(/[. ]+$/, ''));
  }
  matchers.push(...[...names].map(literalName));
  return (name) => matchers.some((matches) => matches(name));
}
