# Bash pattern matching

`src/core/pi-session/bash-glob.ts` decides whether bash's filename expansion of a pattern reaches a path. The control-file
scan (`TextScan.globMatches` in `control-file-gate.ts`) matches every shell pattern with it, so a word naming a control file
is read as bash reads it ([Control files](permissions.md#control-files)). It replaces picomatch there, whose syntax is not
bash's: it compiles the text after an empty or unclosed `[]` as a regular expression, reads `[!x]` as a set holding `!`
with `nonegate`, reads `(a|b)` as a group, and knows no collating symbols, equivalence classes or bash's bracket parsing.

## Scope

The matcher reads the pattern form the parser gives (`ShellRedirect.pattern`): a backslash escapes the next character,
everything else is as written. Brace expansion happened before (`bash-braces.ts`), extglob is off (the default of the
non-interactive bash the tools run), and there is no globstar. Nothing here reads the disk.

## Rules

Each rule was observed on GNU bash 5.3.15 (Git for Windows) with `case "$name" in $pattern)` and with filename expansion in
a folder; `[[ $name == $pattern ]]` is not used, since bash reads a `[[ ]]` pattern as if extglob were on.

1. **Segments.** The pattern is split at each `/`, an escaped `\/` included, before any bracket is read, so `d[/]f` is the
   segments `d[` and `]f`. A path matches when it has as many segments and each matches its own. No wildcard or bracket
   expression matches `/`.
2. **Leading dot.** Without `dot` (bash's dotglob), a segment's leading `.` is matched only by a literal `.` or `\.` at the
   pattern segment's start: `*`, `?`, `[.]x`, `[!a]x`, `[[:punct:]]x` and `[[.period.]]x` never match `.x`.
3. **Escapes and wildcards.** `\c` is `c`. `*` matches any run of characters, `?` one. A lone trailing `\` is a literal
   backslash, except that a `*` followed only by `*` and `?` up to it matches nothing (`?\` matches `x\`, `*\` and `*?\`
   match nothing).
4. **Extglob syntax is text.** `!(x)`, `@(x)`, `*(a)`, `+(a)`, `?(a)` and `|` are literal; `*(a)` is a `*` then `(a)`.
5. **Bracket expressions.** After `[`, a `!` or `^` negates, and a `]` right after them (or after `[`) is a member. Each
   element is one of:
   - a character, or `\c` for `c`;
   - a class `[:name:]`: `alnum`, `alpha`, `ascii`, `blank`, `cntrl`, `digit`, `graph`, `lower`, `print`, `punct`, `space`,
     `upper`, `word`, `xdigit` (case-sensitive names); its name has escapes removed, it ends at a `:` (escaped or not)
     right before a plain `]`, and any other `]`, escaped or not, ends the scan, which makes the `[` a plain member
     (`[[:a]b:]]` is `[[:a]` then `b:]]`). An unknown name holds nothing (`[[:foo:]x]` holds only `x`);
   - a collating symbol `[.name.]`: found by a raw search for the next `.]`, crossing `]` and backslashes
     (`[[.].]]` holds `]`, `[[.\.]]` holds `\`). Its name is one character or a POSIX portable character set name (below);
     any other name holds nothing. With no `.]` the `[` is a plain member;
   - an equivalence class `[=c=]`: found by a raw search for `=]` that a `]` first ends (`[[=]=]]` is `[[=]` then `=]]`);
     one character holds that character and what the locale's collation joins to it, any other name holds nothing;
   - a range `x-y`, where `x` is a character or collating symbol and the `-` is followed by something other than `]`.
     Its end is a character, `\c`, or a collating symbol; a `[:` or `[=` there is a plain `[` end (`[a-[:digit:]]` is
     the range `a-[`, then `:digit:` and a `]`, then a literal `]`). Ranges compare codes (bash 5's globasciiranges); a
     reversed range holds nothing; an unknown collating symbol ends a range at the highest code and starts one that
     holds nothing. A `-` after a range is a member (`[a-a-c]` holds `a`, `-`, `c`).
6. **Where a bracket expression ends depends on the character.** For a character `c`, bash reads the elements above in
   order. When one holds `c`, it finds the closing `]` from there reading elements without ranges, so a `[=b=]` or
   `[:digit:]` that was a range's end is read whole (`[\a-ca-[=b=]]` matches `a` and `=]`). When no element holds `c`, the
   `]` ending that same scan closes it. Where the scan for `c` reaches the pattern's end, through the elements or the
   search after a match, the `[` is a literal `[` for that character (`[[ab` matches `[[ab`; `[aa-[:digit:][` matches
   `d[` but not `a[`). A negated expression matches when no element holds `c` and the scan closes.

### Collating symbol names

`NUL` to `IS1` by their POSIX names (`SOH`, `alert`, `backspace`, `tab`, `newline`, `vertical-tab`, `form-feed`,
`carriage-return`, `ESC`, …, and `BS`, `HT`, `LF`, `VT`, `FF`, `CR`, `FS`, `GS`, `RS`, `US`), `space`, the punctuation
names (`exclamation-mark` … `tilde`, with `hyphen` and `hyphen-minus`, `period` and `full-stop`, `slash` and `solidus`,
`backslash` and `reverse-solidus`, `circumflex` and `circumflex-accent`, `left-brace` and `left-curly-bracket`, …),
`zero` to `nine`, `underscore` and `DEL`. Bash refuses `BEL` and `low-line`.

## Locales and case

- **C locale** (`locale: 'C'`): text is UTF-8 bytes, so `?` matches one byte of `é` and `??` all of it; classes hold ASCII
  only. Git Bash runs in it when `LANG` and `LC_*` are unset.
- **UTF-8 locale** (`locale: 'UTF-8'`): text is characters, Cygwin's 16-bit wide characters on Windows (`??` matches an
  emoji there, `?` on Linux). A non-ASCII character's class membership is the locale's, which the matcher does not know.
- **Equivalence classes** in either: Cygwin's C locale joins `a`, `A` and Latin-1's accented bytes (`[[=e=]]` matches
  `E` and the byte `0xE9`); a UTF-8 locale joins accented letters and cases.

Where the locale decides (a non-ASCII class member, an equivalence class of a letter or of a non-ASCII character), the
matcher counts the member as possibly holding the character, in a negated expression too, so it never misses a match
bash may make. `locale: 'any'` matches when either reading matches; the control-file scan uses it, since the shell's
locale is the user's.

`nocase` lets each character match in either case, applied per character before negation, so `[!a]` with `nocase`
matches `A` as bash without nocaseglob does. The control-file scan sets it on Windows and macOS: Git Bash's and macOS
bash's globbing compare case, while the file system finds a literal name in either case.

## Matching cost

Each segment is matched by NFA simulation over pattern positions: every name character steps each live position once, and
a step reads at most one bracket expression, so time is linear in the name's length (at most the pattern's length squared
per character), never exponential, whatever its run of `*`.

## What the control-file scan adds

`globText` marks each escaped character with a NUL before it, so `globMatches` cuts the literal folder at a real
separator and hands the matcher `\c` for each mark; an escaped `/`, and on Windows an escaped backslash, is a separator.
A segment `**` reaches any depth below the literal folder although bash without globstar reads it as `*`. Bash passes a
pattern that matches nothing on as written (no nullglob or failglob), and a word whose `[` never closes is no pattern, so
each pattern word, and a brace word's cover with its `*` as text, is also resolved as a path as written, except a `cd`
target: Win32 collapses `zz*/..` without reading `zz*`, so a native program given `~/.damocles/pi/agent/zz*/../auth.json`
opens `auth.json`. A PowerShell
word goes through this matcher with `dot` set, since a native program may expand it as bash does, and also through
PowerShell's own matcher ([PowerShell wildcards](powershell-wildcards.md)); a match by either counts.

## Checking against bash

`node scripts/bash-glob-differential.ts [pairs] [seed]` runs bash (`BASH_GLOB_BASH`, else Git Bash or `/bin/bash`) on
random patterns built from the elements above and names derived from them: `case` in the C locale must agree exactly,
except a name the matcher alone matches through an equivalence class; `case` under `C.UTF-8` and under `nocasematch` must
never match a pair the matcher misses; filename expansion in a folder of dotfiles and bracket-named files must give the
same names, except words bash does not read as patterns. On bash 5.3.15 (Git for Windows), seeds 0x6106 and 1 to 8, 24,000
or 30,000 pairs each, every check gave zero mismatches.

## Sources

- GNU Bash Reference Manual, "Pattern Matching" and "Filename Expansion" (the `[...]`, `[:class:]`, `[=c=]`, `[.symbol.]`
  syntax, dotglob, globasciiranges, extglob).
- POSIX.1-2017, XCU 2.13 "Pattern Matching Notation" and XBD 9.3.5 "RE Bracket Expression" (bracket syntax, a leading `]`,
  `-` placement), and XBD 6.1 "Portable Character Set" (collating symbol names).
- Black-box runs of GNU bash 5.3.15 (x86_64-pc-cygwin, Git for Windows) for every rule above. No bash, glibc or other
  GPL or LGPL source was read.
