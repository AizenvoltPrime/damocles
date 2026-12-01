# cmd and Windows wildcards

The control-file scan ([Control files](permissions.md#control-files)) reads text that `cmd` runs as cmd reads it, and a
pattern a Windows program matches itself as Windows matches it. `src/core/pi-session/cmd-structure.ts` reads cmd's command
line, `cmdText` in `control-file-gate.ts` judges what its commands open, and `src/core/pi-session/windows-wildcard.ts` holds
the matcher and the list of programs that expand their own arguments.

## Where cmd's text comes from

`cmd /c`, `/k` and `/r` (Git Bash's `//c` included) run the rest of the command line cmd gets. That line is built by the
shell that starts cmd: Git Bash quotes an argument holding whitespace or `"` and escapes its quotes as `\"`
(`msysCommandLine`), PowerShell passes its arguments as Windows PowerShell 5.1 does (`psCommandLines`), and cmd started from
cmd gets the rest of its own command as written. A `/k` text runs as a `/c` text does; cmd with neither reads its commands
from its standard input, so text piped or redirected to it is read line by line as `/c` text.

## How cmd reads it

As `cmd /?` documents and real cmd behaves (`cmd-structure.ts`):

1. **Quotes after `/c`.** cmd keeps the first and last quote only when there is no `/s`, exactly two quotes, no `&<>()@^|`
   between them, whitespace between them and the text names a program; otherwise it drops them. The scan reads both ways.
2. **`%NAME%`** expands before anything else, from the command's own variables (`X=... cmd //c ...`, `export`) and
   Damocles' environment, names without case. An unset name stays as written. `%NAME:~n,m%` and `%NAME:a=b%` are computed,
   and so is a variable the command sets where Damocles' value may stand too and differs (`true || X=a; cmd //c ...`), and
   one cmd expands again after its own `set` ran (`set X=...& call type %X%`, a later line of its input).
3. **Carets, separators and redirections.** `^` escapes the next character outside quotes, `&`, `&&`, `||` and `|` split
   commands, and each `<`, `>` or `>>` target is a file the command opens (`echo x > %USERPROFILE%\.dam^ocles\hooks.json`).
   A pipe's sides run in child cmd processes that read their text again.
4. **`!NAME!`** (delayed expansion, `/v:on` or the registry's default) is computed: the scan judges every control file
   below its literal folder.

A line cmd's reading cannot follow (a parenthesized group, a label, a switch it does not know) is read word by word, every
word a path and a pattern, with `%NAME%` expanded and the shell text each command starts parsed.

## What cmd's commands open

- `type` opens each file it names and refuses a folder; `copy` (each `+` part too), `move`, `ren` (its new name in the
  source's folder), `del`, `erase`, `md`, `rd` and `mklink` open or change what they name, a folder's files included. `dir`
  prints names, as `ls` does. Their switches (`/y`, `/s`) are no paths.
- `cd`, `chdir` and `pushd` move to the folder they name; a pattern moves to the first folder it matches.
- `for` reads its root (`/r`), its set (files a pattern gives, a `/f` file's lines, or a `/f` command's output, whose text
  is parsed), then runs its command for each item. `if` tests its condition and runs its command, either branch of an
  `else`. `call` reads its text again; `start` runs the command after its title and options, in the folder `/d` names.
- `echo`, `set`, `rem`, `title` and cmd's other commands that only print or set text open nothing.
- Any other name is a program: its arguments, split as the C runtime splits them, are paths, and patterns where the
  program may expand them (below). A program that walks a folder when given none (`rg`) walks the folder cmd is in.
- A walker reaches where the links below its folders lead ([Link index](link-index.md#walkers-that-follow-links)): a
  program by its own rules (`rg -L`, `robocopy`, `xcopy`), `for /r` below its root, and `dir` with `/s` or a `DIRCMD` set,
  which lists names, with no folder named the folder cmd is in. Observed with a junction in a scratch folder: `for /r` and
  `dir /s` both enter it.

## Windows wildcards

Observed with `cmd /c type "<folder>\<pattern>"` on Windows 11 (cmd 10.0.26300) in a folder holding `auth.json`, whose 8.3
short name is `AUTH~1.JSO`:

| Pattern | Matched `auth.json` |
| --- | --- |
| `a*h.json`, `a?th.json`, `auth.*`, `auth.json?` | yes |
| `*.jso`, `AUTH~1.*`, `<.jso` (the short name) | yes |
| `a<.json`, `aut>.json`, `auth.j>>>>` | yes |
| `a*h.json.`, `a*h.json ` (trailing dot or space) | yes |
| `auth?????`, `auth*.`, `auth<`, `A[U]TH.json` | no |
| `ag*\auth.json` (a pattern in a folder part) | refused |
| `type < a*h.json` (a redirection) | refused |

`windowsWildcard` matches more than Windows, never less: `*` and `<` are any run, `?` and `>` one character or none, `"` and
a `.` before a wildcard or at the end a dot or none, case is ignored, a trailing dot or space of the pattern may drop, and a
name matches by its long name or by any short name NTFS may give it (the first one to six characters of its base, `~` and
any number, or its first two characters, four hex digits, `~` and a digit, then its extension's first three characters; a
character outside ASCII may be any). `*` matches a name starting with a dot. The scan reads every part from the first one
holding a wildcard with it, folder parts included, after collapsing `.` and `..` as Win32 does, and `**` is one part.

## Programs that expand wildcards

A program built with MSVC's `setargv.obj` or `wsetargv.obj`, or MinGW's `_CRT_glob`, expands a wildcard argument itself
before `main`, quoted or not; others match their arguments themselves. Bash hands a quoted word on as written, so such a
program still matches it. Observed from Git Bash in a scratch folder holding a fake `auth.json`, a program counting as
expanding when it opened or listed the file:

| Expands | Does not |
| --- | --- |
| `findstr` (short names and `<` too, quoted or not), `more.com`, `fc`, `comp`, `xcopy`, `robocopy` (its file filters), Windows' `tar.exe`, `attrib`, `icacls`, `print`, `expand`, `where`, MinGW `antiword` | `git` (both `git.exe`), `node`, `python`, `rg`, `certutil`, Windows' `sort.exe`, OpenSSH's `ssh-keygen`, MinGW `openssl`, `curl`, `gettext`, `brotli`, and Git Bash's own MSYS2 programs (`cat`, `xxd`, `find`, `tar`) |

`mayExpandWildcards` reads a program as one that may expand unless it is known not to: the programs observed not to, the
runtimes whose argument parsing never expands (Go, Rust, .NET, node and npm's shims), the shells, and, for a bare name in
Git Bash, the programs of Git's `usr/bin` and bash's builtins, which bash finds first. A word of such a program whose role
is a path (`argumentRoles`) and holds `*`, `?`, `<`, `>` or `"` is judged as a Windows pattern too, from bash, PowerShell
and cmd alike; findstr's and find's search string is no path. Words whose roles are not paths keep their reading, so
`git log --grep='a*b'`, `node -e "..."` and `rg 'a.*b'` are unaffected. The reading applies on Windows only.

## Sources

- cmd's own help on Windows 11: `cmd /?` (the `/c`, `/k`, `/s`, `/v` switches and the quote rule), `help for` (the set's
  wildcards, `/d`, `/r`, `/l`, and `/f`'s file set, string and command) and `help if` (its conditions and `else`).
- Microsoft Learn: Naming Files, Paths, and Namespaces (8.3 short names, trailing dots and spaces); Expanding wildcard
  arguments (`setargv.obj`, `wsetargv.obj`, which expand `*` and `?` "in the same manner as operating system commands").
- Black-box runs of cmd 10.0.26300, Windows PowerShell 5.1, pwsh 7 and Git for Windows' bash and programs for every row
  above. No GPL or LGPL source was read.
