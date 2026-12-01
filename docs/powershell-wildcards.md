# PowerShell wildcards

`src/core/pi-session/ps-wildcard.ts` decides whether a PowerShell wildcard may reach a name. `psWildcard` is `-like`;
`psPathSegment` is one segment of a `-Path` as the FileSystem provider reads it (`Get-ChildItem`, `Get-Content`,
`Copy-Item` and the other provider cmdlets), in Windows PowerShell 5.1 or pwsh 7, a match by either counting. The
control-file scan reads each PowerShell word with it ([Control files](permissions.md#control-files)), and the read-only
check reads registry and `/proc` segments with it ([Read-only shell commands](permissions.md#read-only-shell-commands)).

## What reaches the matcher

The gate's PowerShell tokenizer (`scanPowershell`) gives each word as the command receives it. PowerShell's parser reads a
backtick outside single quotes, so `aut`[!h].json` and `"aut`[!h].json"` reach the cmdlet as `aut[!h].json`, a wildcard;
inside single quotes the backtick stays, and the provider reads it (below). A computed word's bare backticks are read the
same way (`psEscapeForms`). Quoting never stops a cmdlet's wildcard. A backtick left in a word is a character of it, never an
unexpanded part, as it is in a bash word.

`-LiteralPath` takes no wildcard. The scan does not bind parameters: every word holding `*`, `?` or `[` is read as a
pattern, from its first segment holding one of them or a backtick, and every word is also resolved as written through the
command's free text, so `-LiteralPath 'x[1]\f'` names the file `x[1]\f`, and a `-LiteralPath` value may also block as a
pattern would. A native program gets the word as written,
and Git's programs expand it again as bash does, so each PowerShell word is matched as bash reads it too
([Bash pattern matching](bash-glob.md)), except a path of a cmdlet the scan knows (`Get-Content`), which only the provider
expands.

## `-like`

Observed on Windows PowerShell 5.1.26100 and pwsh 7.6.1, with `-like` on generated pairs.

1. **Wildcards.** `*` matches any run of characters, `?` one UTF-16 unit (`??` for an emoji). `/`, `\` and a leading `.`
   are plain characters.
2. **Escapes.** `` `c `` is `c`, inside a bracket expression too (`` [`]] `` holds `]`). A trailing lone backtick is a
   literal backtick (`` a` `` matches `` a` ``), except that the pattern `` ` `` alone matches only the empty string.
3. **Bracket expressions.** There is no negation: `!` and `^` are members, so `[!a]` holds `!` and `a`. A `]` right after
   `[` is a member (`[]a]`), a `[` inside is a member (`[a[]`), and a `]` outside a set is literal (`a]`). `x-y` is a range
   unless `]` follows the `-`; a `-` first, last or right after a range is a member (`[a-c-e]` holds `a`-`c`, `-`, `e`). A
   range end may be escaped (``[a-`c]``).
4. **Refused patterns.** An unclosed `[` (`a[b`, ``[a`]``), an empty `[]`, a reversed range (`[c-a]`), and a range
   ending in `[`, escaped or not (`[a-[]`), are errors: `-like` throws and the provider cmdlet fails without reading
   anything. The matcher matches nothing for them.
5. **Case.** Two characters are equal when they share a lower or an upper case form (`k` and the Kelvin sign; `i` and `İ` in
   5.1 only). A range holds a character when a character equal to it lies between the bounds as written: `[A-z]` holds
   `_`, `[!-a]` holds `b` (through `B`), and `[z-ı]` holds `i` and `I` in both versions. The matcher uses JavaScript's case mappings, the
   first unit of a longer lower case form included, which also joins `ı` with `I` and `ſ` with `s`, more than PowerShell.

## The FileSystem provider

Observed with `Get-ChildItem -Force -Path`, `Get-Content -Path`, `Get-Item -Path` and `Copy-Item -Path` in a temporary
folder, on NTFS with 8.3 names on.

- **Segments.** The path is split at `/` and `\` before any bracket is read (`d[\]r` is the segments `d[` and `]r`, an
  error), and each segment is matched against one folder's names.
- **`.` and `..`.** Both are collapsed before the wildcards are read: `zz*\..\f` and `zz[\..\f` read `f`. A segment of
  other dots or spaces is a name (`...`, ` `), and trailing dots and spaces stay part of a wildcard segment (`auth.js?n.`
  matches nothing); Win32 drops them from a path with no wildcard.
- **Dot names and hidden files.** `*` matches `.dot`. A hidden file is skipped without `-Force` and given with it, so the
  matcher counts it. `?dot` did not give `.dot`, though `-like` matches it; the matcher does.
- **Backticks.** Each backtick has one reading, decided by the whole path. A path holds a wildcard when a `*`, `?`, `[` or
  `]` no backtick escapes is in it (`WildcardPattern.ContainsWildcardCharacters`). A path with none is opened as
  `WildcardPattern.Unescape` gives it: a doubled backtick is one backtick, a backtick before `*`, `?`, `[` or `]` is dropped,
  and any other stays (`` 'a`[1`].txt' `` opens `a[1].txt`, `` 'a``b.txt' `` opens `` a`b.txt ``,
  `` 'a`u`t`h`.`j`s`o`n' `` opens nothing). Windows PowerShell 5.1's `Get-Content` unescapes such a path once more
  (`` 'a```b.txt' `` reads `` a`b.txt `` there, `` a``b.txt `` in pwsh 7). In a path with a wildcard, each segment holding
  one, and the last segment, goes through `LocationGlobber.ConvertMshEscapeToRegexEscape` before it is matched: a doubled
  backtick becomes one, which then escapes the next character (`` a``[1].txt `` reads `a[1].txt`, `` x``y.t* `` matches
  `xy.txt`), and any other backtick becomes a backslash, which no Windows name holds (`` 'a`u`th.js*' ``, `` 'a`*' `` and
  `` 'auth.js`n*' `` match nothing; inside a bracket expression `` [`-_] `` is the range `\`-`_`, holding `]`, `^` and
  `_`). Any other segment of such a path is the folder `Unescape` names (`` 'a``b\c.t*' `` and `` 'a`b\c.t*' `` look in
  `` a`b ``).
- **`?`.** about_Wildcards says `?` matches zero or one character for files. No run showed it match none (`auth?.json` never
  gave `auth.json`), but the matcher lets it.
- **Literal reading.** Each segment also matches the name it spells as written, with or without its trailing dots and
  spaces, as `-LiteralPath` and Win32 read it.
- **Not matched.** A wildcard never matches an 8.3 short name in either version (`*.jso` does not give `longfilename.json`).
  `-Filter` does in 5.1 (`FindFirstFile`), but it only narrows a `-Path` the scan already reads.

## Matching cost

Each reading is matched by NFA simulation over pattern elements, linear in the name's length, whatever its run of `*`. A
segment has one wildcard reading and at most four literal ones, whatever its number of backticks.

## Checking against PowerShell

`node scripts/ps-wildcard-differential.ts [pairs] [seed] [providerPatterns]` runs `powershell.exe` and pwsh (`PS_WILDCARD_PWSH`,
else `C:\Program Files\PowerShell\7\pwsh.exe`) on random patterns of literals, `*`, `?`, escapes and bracket expressions,
with names derived from them, case pairs (`k` and Kelvin, `i`, `ı`, `İ`, `ǅ`, `ſ`) and an emoji: `-like` on each pair, and
`Get-ChildItem -Force -Path` of each provider pattern in a folder of 80 files named with brackets, backticks and dots. It
exits 1 when PowerShell matches a pair the matcher does not. On Windows PowerShell 5.1.26100 and pwsh 7.6.10, seeds 1 to 5,
each 12,000 `-like` pairs and 600 provider patterns (48,000 pairs), no shell matched a pair the matcher missed. The matcher
alone matched 1 to 7 `-like` pairs per seed and shell, each a case rule past ASCII above or a lone surrogate, which the
UTF-8 file carrying the pairs cannot hold, and 91 to 224 provider pairs, from those case rules, `?` matching none and the
literal readings of rule "Literal reading".

## Sources

- Microsoft Learn, about_Wildcards (`*`, `?` matching zero or one character for files, `[a-l]`, `[bc]`, the backtick
  escape, case-insensitive parameters, `-LiteralPath`, single quotes keeping backticks for `-Path`).
- Microsoft Learn, `System.Management.Automation.WildcardPattern` class (`ContainsWildcardCharacters`, `Escape`,
  `Unescape`, `IsMatch`).
- PowerShell's source (MIT): `LocationGlobber.cs` (`ConvertMshEscapeToRegexEscape`, `GenerateNewPSPathsWithGlobLeaf`) and
  `regex.cs` (`WildcardPattern.Unescape`) for rule "Backticks".
- Black-box runs of Windows PowerShell 5.1.26100 (`powershell.exe`) and pwsh 7.6.1 and 7.6.10 on Windows 11 for every rule
  above.
