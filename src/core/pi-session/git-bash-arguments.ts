// msys2-runtime's rewrite of each argument a Git Bash program hands a program that does not load msys-2.0.dll
// (msys2_path_conv.cc `convert`, ported line by line; docs/invariants.md "Permissions and plan mode", Git Bash's paths).

type PathType = 'none' | 'simpleWindows' | 'escapeWindows' | 'windowsList' | 'unc' | 'escaped' | 'rooted' | 'posixList' | 'relative' | 'url';

/** An argument as the native program gets it: its text, and the Windows path each rooted POSIX path in it became. */
export interface ConvertedArgument {
  readonly text: string;
  readonly paths: readonly string[];
}

/** No placement for a rooted path, which leaves the conversion unknown. */
class Unplaced extends Error {}

const isAlpha = (c: string): boolean => /^[A-Za-z]$/.test(c);
const isAlnum = (c: string): boolean => /^[A-Za-z0-9]$/.test(c);
const isSpace = (c: string): boolean => /^[ \t\n\v\f\r]$/.test(c);

/**
 * `arg` as msys2-runtime hands it to a native program, MSYS_NO_PATHCONV and MSYS2_ARG_CONV_EXCL aside: a rooted path, a `:`
 * list of them, and one after `=`, a quote, `,` or an option's letter, each placed by `toWindows` (a POSIX path without `..`
 * to its Windows path, `/`-separated); undefined where `toWindows` places none.
 */
export function msysArgument(arg: string, toWindows: (posix: string) => string | undefined): ConvertedArgument | undefined {
  try {
    return convert(arg, toWindows);
  } catch (err) {
    if (err instanceof Unplaced) return undefined;
    throw err;
  }
}

function convert(s: string, toWindows: (posix: string) => string | undefined): ConvertedArgument {
  // C reads past a range's end into the string, and its terminator as '\0'
  const ch = (i: number): string => s[i] ?? '\0';
  const memchr = (from: number, c: string, n: number): boolean => n > 0 && s.slice(from, from + n).includes(c);
  let out = '';
  const paths: string[] = [];
  const copy = (from: number, to: number): void => {
    out += s.slice(from, Math.min(to, s.length));
  };
  const slashed = (from: number, to: number): void => {
    out += s.slice(from, Math.min(to, s.length)).replaceAll('\\', '/');
  };

  const findType = (src: { i: number }, end: number): PathType => {
    let it = src.i;
    if (ch(it) === '\0' || it === end) return 'none';
    const skip = (): PathType => {
      src.i = end;
      return 'none';
    };
    if (ch(it) === '~' || ch(it) === ':') return skip();
    for (; it !== end && ch(it) !== '\0'; it++) {
      const c = ch(it);
      if ('`\'*?[]'.includes(c)) return skip();
      if (c === '/' && it + 1 < end && ch(it + 1) === '~') return skip();
      if (c === ':') {
        if (it + 1 < end && ch(it + 1) === ':') return skip();
        if (it + 1 < end && ch(it + 1) === '.') {
          if (it + 2 < end && ch(it + 2) === '/') return skip();
          if (it + 3 < end && ch(it + 2) === '.' && ch(it + 3) === '/') return skip();
        }
      }
      if (c === '@' && it + 1 < end && ch(it + 1) === '@') return skip();
    }
    it = src.i;
    // a UTF-16 unit past 0x7f stands for UTF-8 bytes, each with the high bit C tests
    while (!isAlnum(ch(it)) && ch(it).charCodeAt(0) < 0x80 && !'/\\:-.'.includes(ch(it))) {
      it = ++src.i;
      if (it === end || ch(it) === '\0') return 'none';
    }
    if (it + 1 === end) return ch(it) === '/' ? 'rooted' : 'simpleWindows';
    if (isAlpha(ch(it)) && ch(it + 1) === ':') {
      if (ch(it + 2) === '\\') return 'simpleWindows';
      if (ch(it + 2) === '/' && !memchr(it + 2, ':', end - (it + 2))) return 'simpleWindows';
      if (ch(it + 2) === '/' && memchr(it + 2, ';', end - (it + 2))) return 'windowsList';
    }
    if (ch(it) === '.' && (ch(it + 1) === '.' || ch(it + 1) === '/') && !memchr(it + 2, ':', end - (it + 2))) return 'relative';
    if (ch(it) === '/') {
      it += 1;
      if (isAlpha(ch(it)) && ch(it + 1) === ':') return 'escapeWindows';
      if (ch(it) === '.' && ch(it + 1) === '.') return 'simpleWindows';
      if (ch(it) === '/') {
        it += 1;
        if (ch(it) === ':') return 'url';
        if (ch(it) === '/') return 'escaped';
        return memchr(it, '/', end - it) ? 'unc' : 'escaped';
      }
      for (; ch(it) !== '\0' && it !== end; it++) {
        if (ch(it) === ':') return '/:.'.includes(ch(it + 1)) ? 'posixList' : 'windowsList';
        if (ch(it) === ';') return 'windowsList';
      }
      return 'rooted';
    }
    let startsWithMinus = false;
    let startsWithMinusAlpha = false;
    let onlyDots = ch(it) === '.';
    let hasSlashes = false;
    if (ch(it) === '-') {
      startsWithMinus = true;
      it += 1;
      if (isAlpha(ch(it))) {
        it += 1;
        startsWithMinusAlpha = true;
        if (memchr(it, ';', end - it)) return 'windowsList';
      }
    }
    for (let it2 = it; ch(it2) !== '\0' && it2 !== end; it2++) {
      let c = ch(it2);
      if (startsWithMinusAlpha) {
        if (isAlpha(c) && ch(it2 + 1) === ':' && ch(it2 + 2) === '/') return 'simpleWindows';
        if (c === '/' && !memchr(it2, ',', end - it2)) {
          src.i = it2;
          return findType(src, end);
        }
        startsWithMinusAlpha = false;
      }
      if (c === '\'' || c === '"') startsWithMinus = false;
      if (c === '=' || (c === ':' && startsWithMinus) || c === '\'' || c === '"') {
        src.i = it2 + 1;
        return findType(src, end);
      }
      if (c === ',' && startsWithMinus) {
        src.i = it2 + 1;
        return findType(src, end);
      }
      if (c === ':' && it2 + 1 !== end) {
        it2 += 1;
        c = ch(it2);
        if (c === '/' || c === ':' || c === '.') {
          if (c === '/' && ch(it2 + 1) === '/') return 'url';
          if (!onlyDots && !hasSlashes) return skip();
          return 'posixList';
        }
        if (!memchr(it2, '=', end - it2)) return 'simpleWindows';
      } else if (c !== '.') {
        onlyDots = false;
        if (c === '/' || c === '\\') hasSlashes = true;
      }
    }
    return 'simpleWindows';
  };

  const posixToWin32 = (from: number, to: number): void => {
    if (from === to) return;
    const windows = toWindows(s.slice(from, to));
    if (windows === undefined) throw new Unplaced();
    paths.push(windows);
    out += windows;
  };

  const rooted = (from: number, to: number): void => {
    let realTo = to;
    if (ch(realTo) === '\0') {
      realTo -= 1;
      if (ch(realTo) !== '\'' && ch(realTo) !== '"') realTo += 1;
    }
    if (s.slice(from, realTo) === '/dev/null') out += 'nul';
    else posixToWin32(from, realTo);
    if (realTo !== to) out += ch(realTo);
  };

  const convertPath = (from: number, to: number, type: PathType): void => {
    if (type === 'simpleWindows' || type === 'relative' || type === 'windowsList') copy(from, to);
    else if (type === 'escapeWindows' || type === 'escaped') slashed(from + 1, to);
    else if (type === 'unc' || type === 'url') slashed(from, to);
    else if (type === 'rooted') rooted(from, to);
    else if (type === 'posixList') posixList(from, to);
  };

  const subConvert = (from: number, end: number, isUrl: boolean): void => {
    const src = { i: from };
    const type = isUrl ? 'url' : findType(src, end);
    copy(from, src.i);
    if (type === 'none') return;
    const start = out.length;
    convertPath(src.i, end, type);
    if (!isUrl) out = out.slice(0, start) + out.slice(start).replaceAll('/', '\\');
  };

  const posixList = (from: number, to: number): void => {
    let it = from;
    let beg = it;
    let prevWasColon = false;
    let isUrl = false;
    for (; ch(it) !== '\0' && it !== to; it++) {
      if (ch(it) === ':') {
        if (prevWasColon) continue;
        if (ch(it + 1) === '/' && ch(it + 2) === '/' && isAlpha(ch(beg))) {
          isUrl = true;
          for (let p = beg; p !== it; p++) {
            if (!isAlnum(ch(p)) && ch(p) !== '+') {
              isUrl = false;
              break;
            }
          }
          if (isUrl) continue;
        }
        prevWasColon = true;
        subConvert(beg, it, isUrl);
        isUrl = false;
        out += ';';
      }
      if (ch(it) !== ':' && prevWasColon) {
        prevWasColon = false;
        beg = it;
      }
    }
    if (!prevWasColon) subConvert(beg, it, isUrl);
  };

  let needConvert = false;
  for (const c of s) {
    if (c === '\\' || c === '/') {
      needConvert = true;
      break;
    }
    if (isSpace(c)) break;
  }
  if (!needConvert) return { text: s, paths: [] };

  const src = { i: 0 };
  let to = s.length;
  const type = findType(src, to);
  if (type === 'rooted') {
    // a rooted path ends before its first `/..`, which the program gets as written
    for (let it = src.i; ch(it) !== '\0' && it !== to; it++) {
      if (ch(it) === '.' && ch(it + 1) === '.' && ch(it - 1) === '/') {
        to = it - 1;
        break;
      }
    }
  }
  copy(0, src.i);
  if (type !== 'none') convertPath(src.i, to, type);
  if (to < s.length) out += s.slice(to);
  // path.cc `arg_heuristic_with_exclusions` drops the empty entries of a changed argument
  return { text: out === s ? out : out.replace(/;{2,}/g, ';'), paths };
}

/**
 * Whether msys2-runtime hands `arg` on as written under MSYS2_ARG_CONV_EXCL `exclusions` (path.cc
 * `arg_heuristic_with_exclusions`): an entry is `*` or, not empty, begins `arg`.
 */
export function argumentKept(arg: string, exclusions: string): boolean {
  return exclusions.split(';').some((entry) => entry === '*' || (entry !== '' && arg.startsWith(entry)));
}
