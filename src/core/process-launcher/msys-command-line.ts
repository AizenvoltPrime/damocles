// The command line of a program on the msys2 runtime started by a Windows program, which the runtime splits into argv itself
// (docs/invariants.md "Shell cancellation and process lifetime", the `msysRuntime` start).

// glob.cc copies a pattern into `Char patbuf[8192]` only while MB_CUR_MAX entries remain, and UTF-8's 6 is the most of any charset.
export const MSYS_GLOB_ARGUMENT_MAX = 8186;

/**
 * The arguments quoted as the runtime reads them under the child's `MSYS`: with glob on, double-quoted with `\` escaping `\`
 * and `"` (dcrt0.cc `quoted`, `globify`); with it off, as double-quoted runs holding no `"` and each `"` as `'"'`, which
 * `quoted` strips without escapes and `build_argv` joins into one word. Throws `E2BIG` for an argument glob would cut short.
 */
export function msysArguments(args: readonly string[], env: NodeJS.ProcessEnv): string[] {
  if (!msysGlobs(childEnvValue(env, 'MSYS'))) return args.map((arg) => (arg === '' ? '""' : arg.split('"').map((run) => (run === '' ? '' : `"${run}"`)).join(`'"'`)));
  const utf8 = utf8Locale(env);
  args.forEach((arg, index) => {
    if (globLength(arg, utf8) > MSYS_GLOB_ARGUMENT_MAX) {
      throw Object.assign(new Error(`Argument ${index + 1} is too long for a program on the msys2 runtime (Git Bash), which cuts a command-line argument past ${MSYS_GLOB_ARGUMENT_MAX} characters short; it was not started`), { code: 'E2BIG' });
    }
  });
  return args.map((arg) => `"${arg.replace(/[\\"]/g, '\\$&')}"`);
}

/** Whether a start failed because its command line was too long: E2BIG from this refusal or POSIX `execve`, ENAMETOOLONG from libuv past Windows' 32767 characters. */
export function isCommandLineTooLong(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'E2BIG' || code === 'ENAMETOOLONG';
}

/** Whether the runtime globs its command line under this `MSYS` value (environ.cc `parse_options`, `glob_init`); the last `glob` word wins. */
export function msysGlobs(msys: string | undefined): boolean {
  let globs = true;
  for (const word of msysWords(msys ?? '')) {
    const negation = /^(?:no|-)/i.exec(word)?.[0] ?? '';
    const option = word.slice(negation.length);
    const at = option.includes('=') ? option.indexOf('=') : option.indexOf(':');
    if (!/^glob$/i.test(at < 0 ? option : option.slice(0, at))) continue;
    globs = negation === '' && (at < 0 || at < option.length - 1);
  }
  return globs;
}

/** environ.cc `strbrk`: words split at spaces and tabs, a double-quoted part holding them, `\"` a quote inside it. */
function msysWords(text: string): string[] {
  const words: string[] = [];
  let at = 0;
  for (;;) {
    while (text[at] === ' ' || text[at] === '\t') at++;
    if (at >= text.length) return words;
    const space = text.slice(at).search(/[ \t]/);
    const end = space < 0 ? text.length : at + space;
    const quote = text.indexOf('"', at);
    if (quote < 0 || quote > end) {
      words.push(text.slice(at, end));
      at = end + 1;
      continue;
    }
    let word = text.slice(at, quote);
    let from = quote + 1;
    for (;;) {
      const close = text.indexOf('"', from);
      // the runtime reads past the end of an unclosed quote; this takes the rest as the last word
      if (close < 0) return [...words, word + text.slice(from)];
      if (text[close - 1] === '\\') {
        word += `${text.slice(from, close - 1)}"`;
        from = close + 1;
        continue;
      }
      words.push(word + text.slice(from, close));
      at = close + 1;
      break;
    }
  }
}

/** The value of `name` in the block Node builds: it keeps the first in sorted order of names equal but for case, and the runtime reads only the exact name. */
function childEnvValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const kept = Object.keys(env).filter((key) => key.toUpperCase() === name).sort()[0];
  return kept === name ? env[kept] : undefined;
}

/** Whether the runtime's locale is UTF-8: newlib `__get_locale_env` takes LC_ALL, LC_CTYPE, then LANG, else Cygwin's C.UTF-8. */
function utf8Locale(env: NodeJS.ProcessEnv): boolean {
  const locale = ['LC_ALL', 'LC_CTYPE', 'LANG'].map((name) => childEnvValue(env, name)).find((value) => value);
  return locale === undefined || /^utf-?8$/i.test(/\.([^@]*)/.exec(locale)?.[1] ?? '');
}

// glob's entries for an argument: a code point each in UTF-8; elsewhere a non-ASCII one is at most an ASCII CAN and its UTF-8 bytes (strfuncs.cc `_sys_wcstombs`)
function globLength(arg: string, utf8: boolean): number {
  let length = 0;
  for (const char of arg) length += utf8 || char.charCodeAt(0) < 0x80 ? 1 : 5;
  return length;
}
