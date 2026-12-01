// Windows' own wildcard match (FindFirstFile, which cmd's commands and many Windows programs call) and which programs expand
// a wildcard argument themselves; behavior and evidence: docs/cmd-parsing.md "Windows wildcards".

/** A character Windows reads as a wildcard in a name it looks up. */
export const WINDOWS_WILDCARD: RegExp = /[*?<>"]/;

type Token =
  | { readonly kind: 'star' }
  | { readonly kind: 'optional' }
  | { readonly kind: 'dot' }
  | { readonly kind: 'char'; readonly c: string };

/** One character of a name, or a class of characters a short name may hold there. */
type NameChar = string | 'digit' | 'hex' | 'any';

const DIGIT = /^[0-9]$/;
const HEX = /^[0-9a-f]$/i;

function tokens(pattern: string): Token[] {
  const chars = [...pattern];
  return chars.map((c, k): Token => {
    if (c === '*' || c === '<') return { kind: 'star' };
    if (c === '?' || c === '>') return { kind: 'optional' };
    // Win32 reads a `.` before a wildcard or at the end as DOS_DOT, which also matches the end of a name with no dot
    if (c === '"' || (c === '.' && (k + 1 === chars.length || WINDOWS_WILDCARD.test(chars[k + 1]!)))) return { kind: 'dot' };
    return { kind: 'char', c };
  });
}

function equal(p: string, c: NameChar): boolean {
  if (c === 'any') return true;
  if (c === 'digit') return DIGIT.test(p);
  if (c === 'hex') return HEX.test(p);
  return p === c || p.toUpperCase() === c.toUpperCase() || p.toLowerCase() === c.toLowerCase();
}

/** NFA simulation over the tokens, linear in the name's length. */
function matches(pattern: readonly Token[], name: readonly NameChar[]): boolean {
  const closure = (states: Set<number>): Set<number> => {
    for (const state of states) {
      const token = pattern[state];
      if (token !== undefined && token.kind !== 'char') states.add(state + 1);
    }
    return states;
  };
  let states = closure(new Set([0]));
  for (const c of name) {
    const next = new Set<number>();
    for (const state of states) {
      const token = pattern[state];
      if (token === undefined) continue;
      if (token.kind === 'star') next.add(state);
      if (token.kind === 'star' || token.kind === 'optional' || (token.kind === 'dot' && c === '.') || (token.kind === 'char' && equal(token.c, c))) next.add(state + 1);
    }
    if (next.size === 0) return false;
    states = closure(next);
  }
  return states.has(pattern.length);
}

// The most recently used names' short names (`shortNames`, a pure function of the name); a Map iterates oldest first.
const SHORT_NAME_CACHE_SIZE = 4096;
const shortNameCache = new Map<string, NameChar[][]>();

/**
 * Every 8.3 short name NTFS may give `name`, as character classes: the first one to six characters of its base, `~` and a
 * number, or its first two characters, four hex digits, `~` and a digit; then its extension's first three characters. A
 * superset: the number and hash are any, and a character outside ASCII may be any.
 */
function shortNames(name: string): NameChar[][] {
  const known = shortNameCache.get(name);
  if (known !== undefined) {
    shortNameCache.delete(name);
    shortNameCache.set(name, known);
    return known;
  }
  const cleaned = name.replace(/^\.+/, '').replace(/ /g, '');
  const dot = cleaned.lastIndexOf('.');
  const chars = (text: string): NameChar[] => [...text.replace(/\./g, '')].map((c) => (/[+,;=[\]]/.test(c) ? '_' : c.charCodeAt(0) > 0x7f ? 'any' : c));
  const base = chars(dot > 0 ? cleaned.slice(0, dot) : cleaned);
  const extension = dot > 0 ? chars(cleaned.slice(dot + 1)).slice(0, 3) : [];
  const suffix: NameChar[] = extension.length > 0 ? ['.', ...extension] : [];
  const found: NameChar[][] = [];
  for (let length = 1; length <= Math.min(6, base.length); length++) {
    for (let digits = 1; length + 1 + digits <= 8; digits++) found.push([...base.slice(0, length), '~', ...Array<NameChar>(digits).fill('digit'), ...suffix]);
  }
  if (base.length > 0) found.push([...base.slice(0, 2), 'hex', 'hex', 'hex', 'hex', '~', 'digit', ...suffix]);
  shortNameCache.set(name, found);
  if (shortNameCache.size > SHORT_NAME_CACHE_SIZE) shortNameCache.delete(shortNameCache.keys().next().value!);
  return found;
}

/**
 * Whether Windows' lookup of `pattern` may give the folder entry `name`, by its long name or one of its possible short
 * names: `*` and `<` any run, `?` and `>` one character or none, `"` and a `.` before a wildcard or at the end a dot or
 * none, case ignored, the pattern also without its trailing dots and spaces. More than Windows matches, never less.
 */
export function windowsWildcard(pattern: string): (name: string) => boolean {
  const readings = [...new Set([pattern, pattern.replace(/[. ]+$/, '')])].filter((text) => text !== '').map(tokens);
  return (name) => {
    const candidates: NameChar[][] = [[...name], ...shortNames(name)];
    return readings.some((reading) => candidates.some((candidate) => matches(reading, candidate)));
  };
}

// Programs observed or documented not to expand a wildcard argument themselves: their runtime passes it as written.
// Observed: git, node, python, rg, certutil, sort.exe, ssh-keygen, openssl, curl, gettext, brotli; Go, Rust and .NET
// runtimes and npm's own shims never expand. docs/cmd-parsing.md "Programs that expand wildcards".
const NEVER_EXPANDS: ReadonlySet<string> = new Set([
  'git', 'node', 'python', 'python3', 'py', 'pip', 'pip3', 'uv', 'rg', 'fd', 'certutil', 'sort', 'ssh-keygen', 'openssl',
  'curl', 'gettext', 'envsubst', 'brotli', 'npm', 'npx', 'pnpm', 'yarn', 'bun', 'deno', 'tsc', 'cargo', 'rustc', 'go',
  'gh', 'glab', 'dotnet', 'code', 'docker', 'kubectl', 'bash', 'sh', 'pwsh', 'powershell', 'cmd',
]);

// Git for Windows' `usr/bin` programs (MSYS2) and bash's builtins, which a bare name in Git Bash runs: bash hands an MSYS2
// program its words directly, with nothing left to expand.
const MSYS_NAMES: ReadonlySet<string> = new Set((
  '[ [[ arch awk b2sum base32 base64 basename basenc bunzip2 bzcat bzip2 bzip2recover captoinfo cat chattr chcon chgrp chmod '
  + 'chown chroot cksum clear cmp column comm cp csplit cut cygcheck cygpath d2u dash date dd df diff diff3 dir dircolors dirname '
  + 'dos2unix du echo egrep env ex expand expr factor false fgrep file find fmt fold funzip gawk gencat getconf getfacl getopt '
  + 'gkill gpg gpgconf gpgsm gpgtar gpgv grep groups gunzip gzip head hostid hostname iconv id infocmp install join kill ldd '
  + 'less link ln locale locate logname ls lsattr md5sum mintty mkdir mkfifo mkgroup mknod mkpasswd mktemp mount mv nano nice '
  + 'nl nohup nproc numfmt od paste patch pathchk perl pinky pr printenv printf ps ptx pwd readlink realpath rebase regtool '
  + 'reset rm rmdir runcon rview rvim scp sdiff sed seq setfacl sftp sha1sum sha224sum sha256sum sha384sum sha512sum shred '
  + 'shuf sleep split ssh ssh-add ssh-agent ssh-keyscan stat stdbuf strace stty sum sync tabs tac tail tar tee test tic tig '
  + 'timeout toe touch tput tr true truncate tset tsort tty tzset u2d umount uname unexpand uniq unix2dos unix2mac unlink '
  + 'unzip unzipsfx users vdir view vim vimdiff which who whoami winpty xargs xxd yes zcat zipinfo '
  + 'cd pushd popd read export declare local readonly typeset set unset shift source . eval exec exit return let type '
  + 'command builtin alias unalias hash trap wait jobs fg bg getopts times umask ulimit help history enable mapfile readarray'
).split(' '));

/**
 * The index among `words` of the search string the Windows search program at `at` is given, which it never opens: findstr's
 * first operand unless `/c:` or `/g:` gives the strings, find's first. Their options start with `/` (`//` from Git Bash) or `-`.
 */
export function searchStringAt(words: ReadonlyArray<string | undefined>, at: number): number | undefined {
  const name = words[at]?.split(/[\\/]/).at(-1)?.toLowerCase().replace(/\.exe$/, '');
  if (name !== 'findstr' && name !== 'find') return undefined;
  const option = (word: string | undefined): boolean => word !== undefined && /^[/-]/.test(word);
  if (name === 'findstr' && words.some((word, k) => k > at && word !== undefined && /^(?:\/\/?|-)[cg]:/i.test(word))) return undefined;
  const found = words.findIndex((word, k) => k > at && !option(word));
  return found < 0 ? undefined : found;
}

/**
 * Whether the program `name` names may expand a wildcard in an argument itself (a C runtime built with setargv or
 * `_CRT_glob`, or its own matching), started by `caller`: a program not known to leave it alone may.
 */
export function mayExpandWildcards(name: string, caller: 'bash' | 'powershell' | 'cmd'): boolean {
  const base = name.split(/[\\/]/).at(-1)!.toLowerCase().replace(/\.(?:exe|com)$/, '');
  if (NEVER_EXPANDS.has(base)) return false;
  // Git Bash looks a bare name up in its own `usr/bin` first
  const msys = caller === 'bash' && (!/[\\/]/.test(name) || /^\/usr\/bin\//.test(name));
  return !(msys && MSYS_NAMES.has(base));
}
