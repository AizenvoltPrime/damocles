# Bash brace expansion: behavioral specification

This document specifies, without reference to any implementation, how GNU bash 5.3 performs brace expansion on one shell
word, and the contract of the Damocles module `src/core/pi-session/bash-braces.ts`, which reproduces it for the
permission checks. It was written as the specification half of a clean-room process: everything here comes from the GNU
Bash Reference Manual and from black-box runs of bash (see [Provenance](#13-provenance)). An engineer who has never
seen bash's source should be able to implement the module from this document and the test vectors alone.

Every example shows a word as the module receives it (pattern form, [section 2](#2-input-pattern-form)) and the words
bash makes of it, in bash's order. Examples were run on GNU bash 5.3.15. In examples, `→` separates a word from its
expansion, and an expansion is written as a bracketed list of strings (`''` is the empty string). Strings are written
raw: `\,` is two characters, a backslash and a comma, with no further escaping.

## Contents

1. [The module contract](#1-the-module-contract)
2. [Input: pattern form](#2-input-pattern-form)
3. [Terms](#3-terms)
4. [Finding a brace expression](#4-finding-a-brace-expression)
5. [Comma lists](#5-comma-lists)
6. [Sequence expressions](#6-sequence-expressions)
7. [Putting a word together](#7-putting-a-word-together)
8. [Escapes, parameters, substitutions and other characters](#8-escapes-parameters-substitutions-and-other-characters)
9. [Word count, the limit and declined words](#9-word-count-the-limit-and-declined-words)
10. [Surprising bash behaviors](#10-surprising-bash-behaviors)
11. [`braceCover`](#11-bracecover)
12. [Test vectors](#12-test-vectors)
13. [Provenance](#13-provenance)

## 1. The module contract

The module exports exactly two functions.

### `braceExpansion(word: string, limit: number): string[] | undefined`

Returns the words bash's brace expansion produces from `word`, in bash's order, each still in pattern form (escapes,
`${NAME}`, `$()` and every other character kept exactly as written). It returns `undefined` when:

- the expansion has more than `limit` words, or
- the expansion contains a letter sequence whose endpoints differ in case ([section 9.3](#93-letter-sequences-across-the-case-gap)).

A word with no brace expression that bash expands gives `[word]`, unchanged. Empty words are kept: `{,a}` gives
`['', 'a']` (bash itself would then drop the empty word from a command line, which is not brace expansion's doing; see
[section 10](#10-surprising-bash-behaviors)).

The work must stay bounded: the function must be able to tell that the count exceeds `limit` without producing the
words, so that `x{1..9223372036854775807}` returns `undefined` at once and in constant memory. [Section 9.1](#91-counting)
defines the count.

### `braceCover(word: string): { readonly cover: string; readonly dot: boolean } | undefined`

A Damocles helper, not a bash feature: one glob under which every word of the expansion lies, used when the expansion is
too large to list. [Section 11](#11-bracecover) specifies it.

### How the functions are called

`TextScan.patternWord` in `src/core/pi-session/control-file-gate.ts` calls `braceExpansion(pattern, 1024)` on each word
the shell parser gives as a pattern. When the result is `undefined` it calls `braceCover(pattern)` and, when that is
also `undefined`, treats the word as unbounded. A word for which the parser gave no pattern reaches the scan as `$()`.

## 2. Input: pattern form

The input is one shell word as `parseShellStructure` in `src/core/pi-session/readonly-shell.ts` writes it into
`ShellSegment.patterns` and `ShellRedirect.pattern`. The parser builds it as follows; this is the whole alphabet the
module receives.

| Pattern-form text | Where it comes from |
|---|---|
| A plain character `c` | An unquoted character of the word that is not one of the cases below. This includes `{ } , . * ? [ ] ! # ~ = : + - % ^ @ /`, letters, digits, and any other non-ASCII character. |
| `\c` (backslash, then one character) | A character that was quoted (by `\`, `'...'`, `"..."` or `$'...'`) and is one of ``\ * ? [ ] { } , $ ' " ` ( ) < > !`` or whitespace (any character JavaScript's `\s` matches). After a bare `$` (next rows) the parser also escapes quoted name characters `A-Z a-z 0-9 _`. Other quoted characters appear as plain characters. |
| `${NAME}` | A variable reference `$NAME` or `${NAME}` (quoted or not), `NAME` matching `[A-Za-z_][A-Za-z0-9_]*`. The tilde prefixes `~+`, `~-` and `~N` become `${PWD}`, `${OLDPWD}` and `${DIRSTACK}`. |
| `$NAME` (unbraced) | Only an unquoted `$NAME` written directly before an unquoted `{`, kept unbraced because bash expands braces before it reads the name (`$HO{ME,X}`). The next pattern character is then a live `{`. |
| `$` alone | An unquoted `$` that starts no expansion: one followed by a character other than `A-Z a-z 0-9 _ ? @ * # ! $ - ( { ' "`, or by nothing. |
| `$()` (exactly these three characters) | Any other computed part: a command substitution `$(...)`, a backquoted command, an arithmetic expansion `$((...))`, a special or positional parameter (`$1`, `$?`), a `${...}` that is not a plain name, a process substitution, and the start of a `~user` word. Nothing of the original text appears inside the parentheses. |
| `~` | A tilde that bash expands (at the start of the word, or after `=` or `:` in an assignment-like word). Elsewhere `~` is a plain character, so it looks the same. |

Consequences the implementation may rely on, and the test vectors respect:

- A backslash always escapes exactly the next character, and the word never ends in a lone backslash.
- No unescaped whitespace, quote, backquote, `(`, `)`, `<`, `>`, `;`, `|` or `&` appears.
- `${` always begins a complete `${NAME}`; `$(` always begins exactly `$()`.
- A live `$` is never directly followed by a live `{` or `(` except as part of `${NAME}` or `$()`.
- A word may begin with `#` (from a quoted `#`).

The module must still behave sensibly on text outside this alphabet, because the test file
`src/core/pi-session/__tests__/bash-braces.test.ts` passes `${x,y}{a,b}`, which no parser output contains. Sections
[8.2](#82-parameter-references--) and [8.3](#83-substitutions---and-backquotes) give bash's behavior for general
`${...}` and `$(...)`.

## 3. Terms

- **Escaped pair**: a backslash and the character after it. Both characters are literal text, kept in the output as
  written. An escaped character is never brace syntax.
- **Protected unit**: text bash's brace expansion steps over as a whole. In pattern form these are `${...}` (from the
  `$` through the `}` that matches its `{`, [section 8.2](#82-parameter-references--)) and `$(...)` (from the `$`
  through the matching `)`, [section 8.3](#83-substitutions---and-backquotes)). A `$` begins a protected unit only when
  it is live and directly followed by `{` or `(`.
- **Live character**: a character that is neither part of an escaped pair nor inside a protected unit. Only live
  characters can be brace syntax: an opening brace `{`, a closing brace `}`, a comma `,`, and the dots `.` of `..`.
- **Text**: the string being expanded at some level: the whole word, an alternative of a comma list, or a postamble
  ([section 7](#7-putting-a-word-together)). Every rule below applies to a text on its own; positions are positions in
  that text.
- **Brace expression**: a live `{`, the text after it, and a live `}` that bash accepts as closing it, forming a comma
  list ([section 5](#5-comma-lists)) or a sequence expression ([section 6](#6-sequence-expressions)). The text before it is
  the **preamble**, the text after it the **postamble**, the text between the braces the **body**.

## 4. Finding a brace expression

Bash looks for the first brace expression of a text by trying each live `{` from left to right as a candidate opening
brace. The manual summarizes the result ("A correctly-formed brace expansion must contain unquoted opening and closing
braces, and at least one unquoted comma or a valid sequence expression. Any incorrectly formed brace expansion is left
unchanged"), but which `}` closes a candidate, and where the search goes on after a candidate fails, follow the rules
below, which were established by experiment.

### 4.1 The search

1. The search starts at a **restart position**: the start of the text. If the text at a restart position begins with
   the two characters `{}`, those two characters are literal text and the search starts after them.
2. Scanning forward from the search position, skip escaped pairs and protected units. At each live `{`, try it as a
   candidate (4.2). The candidate either **succeeds** (the first brace expression is found), **gives up its brace**, or
   **is skipped whole**.
3. When a candidate gives up its brace, that `{` is literal text and the search continues at the character right after
   it. Braces inside the failed candidate's region are still tried.
4. When a candidate is skipped whole, everything from that `{` through the `}` where it stopped is literal text, and the
   position right after that `}` is a new restart position (rule 1 applies there).
5. If the scan reaches the end of the text without a success, the text has no brace expression.

### 4.2 Trying a candidate

Scan the characters after the candidate `{`, skipping escaped pairs and protected units, while keeping a depth (1 at the
start), a **comma seen** mark and a **dots seen** mark (both clear at the start):

- A live `{` adds 1 to the depth.
- A live `,` when the depth is 1 sets **comma seen**. Its position is a **separator**.
- A live `.` when the depth is 1, immediately followed by a live `.`, which is immediately followed by some character
  other than `}`, sets **dots seen**. An escaped dot never counts: neither `.\.` nor `\..` is a `..`.
- A live `}` when the depth is greater than 1 subtracts 1 from the depth.
- A live `}` when the depth is 1 is a **decision point**. Let the **body** be the text between the candidate `{` and
  this `}`:
  1. If **comma seen**: the candidate succeeds as a comma list, closed by this `}`.
  2. Otherwise, if **dots seen**: if the body is a valid sequence ([section 6](#6-sequence-expressions)), the candidate
     succeeds as a sequence expression closed by this `}`. If not, the candidate fails here: it is **skipped whole**
     when the body is *sequence-like* (4.3), and otherwise it **gives up its brace**.
  3. Otherwise this `}` is ordinary text inside the candidate: the depth stays 1 and the scan goes on.
- Reaching the end of the text: the candidate gives up its brace.

So a `}` met before any comma is simply text, and the candidate may still close at a later `}`; a `..` decides at the
next closing brace whether the group is a sequence; and a `..` directly before a `}` (as in `{a..}`) sets nothing.

### 4.3 Sequence-like bodies

A failed body is sequence-like when, with `R` the text after the first occurrence of `..` anywhere in the body (counting
every pair of dots in the raw text, including dots inside nested braces):

- **numeric**: the body begins with an optional `+` or `-` and then an ASCII digit, and `R` also begins with an optional
  `+` or `-` and then an ASCII digit (whatever follows those digits); or
- **letter**: the body's first character is an ASCII letter and its second character is `.`, and `R`'s first character
  is an ASCII letter and `R` either has length 1 or its second character is `.`.

### 4.4 Examples

| Word | Expansion | Why |
|---|---|---|
| `a{b,c}d` | `['abd', 'acd']` | comma seen before the closing brace |
| `{a}` | `['{a}']` | the `}` comes before any comma, the end comes before another `}` |
| `{a,b` | `['{a,b']` | no closing brace |
| `{{a,b}` | `['{a', '{b']` | the first `{` gives up its brace; the second succeeds |
| `{a,b}}` | `['a}', 'b}']` | closes at the first `}` after the comma |
| `x{a}b,c}` | `['xa}b', 'xc']` | the first `}` is text; the comma then makes the last `}` close |
| `x{},z,}` | `['x}', 'xz', 'x']` | the `}` right after the `{` is text too |
| `{},z,}` | `['{},z,}']` | at the start of a text, `{}` is literal (4.1 rule 1) |
| `{a,b}{},c}` | `['a{},c}', 'b{},c}']` | the postamble `{},c}` starts at a restart position |
| `{a,b}x{},c}` | `['ax}', 'axc', 'bx}', 'bxc']` | here `{}` is not at the start of the postamble |
| `x{a..}b,c}` | `['xa..}b', 'xc']` | `..` directly before `}` sets nothing |
| `x{1..}2}b,c}` | `['x1..}2}b', 'xc']` | same, twice |
| `x{a..bc}d,e}` | `['x{a..bc}d,e}']` | dots seen, invalid body: the candidate fails |
| `x{a..b{c,d}e}f,g}` | `['x{a..bce}f,g}', 'x{a..bde}f,g}']` | gives up its brace (body `a..b{c,d}e` is not sequence-like), so `{c,d}` is still tried |
| `{9{c..d}..1x}` | `['{9c..1x}', '{9d..1x}']` | first `..` is inside `{c..d}`; `R` = `d}..1x` is not numeric: gives up its brace |
| `{9{1..2}..cx}` | `['{9{1..2}..cx}']` | first `..` is inside `{1..2}`; body starts with `9`, `R` = `2}..cx`: numeric, skipped whole |
| `{1..2x}{}{a,b},y}` | `['{1..2x}{}a,y}', '{1..2x}{}b,y}']` | skipped whole; the restart after it makes `{}` literal |
| `{a..bc}{}{a,b},y}` | `['{a..bc}}a', '{a..bc}}b', '{a..bc}y']` | gives up its brace; `{}` is then an ordinary candidate |
| `{a..b.}{}{a,b},y}` | `['{a..b.}{}a,y}', '{a..b.}{}b,y}']` | letter sequence-like, skipped whole |
| `x{{1..2}}a,b}` | `['x1}a', 'x2}a', 'xb']` | `..` inside nested braces never sets dots seen |
| `{a{b,c}}` | `['{ab}', '{ac}']` | outer gives up its brace (no comma at depth 1) |
| `{x..}{a,b}` | `['{x..}a', '{x..}b']` | |
| `3..2{..2ab{1..3}}` | `['3..2{..2ab1}', '3..2{..2ab2}', '3..2{..2ab3}']` | |

## 5. Comma lists

When a candidate succeeds as a comma list, its body is split at its separators (the commas found at depth 1 during the
scan) into **alternatives**, in order. A body with `n` separators has `n + 1` alternatives, any of which may be empty.
Each alternative is a text of its own and is expanded recursively ([section 7](#7-putting-a-word-together)).

| Word | Expansion |
|---|---|
| `{a,b,c}` | `['a', 'b', 'c']` |
| `{,}` | `['', '']` |
| `{,,}` | `['', '', '']` |
| `{a,}` | `['a', '']` |
| `{a,,b}` | `['a', '', 'b']` |
| `a{,}b` | `['ab', 'ab']` |
| `{a..c,d}` | `['a..c', 'd']` |
| `{a,{},b}` | `['a', '{}', 'b']` |
| `x{a}{b,c},d}` | `['xa}b', 'xa}c', 'xd']` (alternatives `a}{b,c}` and `d`) |

A `}` that was text during the scan (4.2 case 3) stays inside its alternative and does not change how the body splits.

## 6. Sequence expressions

A body is a **valid sequence** when it is exactly `X..Y` or `X..Y..S`, where either both `X` and `Y` are integers or both
are single letters, and `S`, when present, is an integer. Nothing else may appear: no escapes, braces, spaces or extra
text.

- **Integer**: an optional `+` or `-`, then one or more ASCII digits `0-9` (leading zeros allowed, any number of them).
  Its value must lie in the signed 64-bit range −9223372036854775808 to 9223372036854775807.
- **Letter**: one ASCII letter `A-Z` or `a-z`. Other characters, including non-ASCII letters, are not letters
  (`{é..f}` is literal).

A body that has dots seen but is not a valid sequence fails as described in [4.2](#42-trying-a-candidate).

### 6.1 Integer sequences

With `x` and `y` the values of `X` and `Y`:

- The sequence is invalid (the candidate fails) when `|y − x|` exceeds 9223372036854775807. Example:
  `{-1..9223372036854775807..9223372036854775807}` is literal, `{-1..9223372036854775806..9223372036854775807}` gives
  `['-1', '9223372036854775806']`.
- The step is `|s|` where `s` is the value of `S`, or 1 without `S`. A step of 0 is 1. The sign of `S` is ignored: the
  direction is always from `x` toward `y`. `S` is invalid when `|s|` exceeds 9223372036854775807, so
  `-9223372036854775808` is not a valid increment though it is a valid endpoint.
- The terms are `x`, then `x ± step`, and so on, moving toward `y` and never past it. `y` itself appears only when the
  step lands on it. The number of terms is `floor(|y − x| / step) + 1`.
- Each term is written in decimal, with `-` for a negative value and never a `+`.

**Zero padding.** An endpoint text *requests padding* when, after an optional leading `-`, it starts with `0` followed by
at least one more digit (`00`, `05`, `-01`, `-00`; but not `0`, `-0`, `+05`, `+00`). If either endpoint requests
padding, the width is the larger of the two endpoint texts' lengths, counting their signs (a `+` counts too), and every
term is padded with zeros to that width: a non-negative term to `width` digits, a negative term to a `-` followed by
`width − 1` digits. Without a request there is no padding. The increment's text never affects padding.

| Word | Expansion |
|---|---|
| `{1..5}` | `['1', '2', '3', '4', '5']` |
| `{5..1}` | `['5', '4', '3', '2', '1']` |
| `{1..10..3}` | `['1', '4', '7', '10']` |
| `{10..1..-3}` | `['10', '7', '4', '1']` |
| `{1..6..2}` | `['1', '3', '5']` |
| `{1..5..10}` | `['1']` |
| `{1..3..0}` | `['1', '2', '3']` |
| `{3..-3..2}` | `['3', '1', '-1', '-3']` |
| `{+1..3}` | `['1', '2', '3']` |
| `{01..3}` | `['01', '02', '03']` |
| `{1..03}` | `['01', '02', '03']` |
| `{-01..2}` | `['-01', '000', '001', '002']` |
| `{-1..02}` | `['-1', '00', '01', '02']` |
| `{-03..2}` | `['-03', '-02', '-01', '000', '001', '002']` |
| `{1..-02}` | `['001', '000', '-01', '-02']` |
| `{-0..2}` | `['0', '1', '2']` |
| `{-0..02}` | `['00', '01', '02']` |
| `{-00..-00}` | `['000']` |
| `{+01..3}` | `['1', '2', '3']` |
| `{+01..03}` | `['001', '002', '003']` |
| `{+1..03}` | `['01', '02', '03']` |
| `{-8..-010..2}` | `['-008', '-010']` |
| `{000000000000000000001..3}` | `['000000000000000000001', '000000000000000000002', '000000000000000000003']` |
| `{9223372036854775807..9223372036854775808}` | `['{9223372036854775807..9223372036854775808}']` |
| `{1..2..-9223372036854775808}` | `['{1..2..-9223372036854775808}']` |
| `{9223372036854775800..9223372036854775807..5}` | `['9223372036854775800', '9223372036854775805']` |

### 6.2 Letter sequences

The terms are the characters from `X` to `Y` by character code (ASCII order), stepping by `|s|` as above (0 means 1,
the sign is ignored), never past `Y`. The increment must still be a valid integer within the 64-bit range;
`{a..z..9223372036854775807}` gives `['a']` and `{a..z..9223372036854775808}` is literal.

| Word | Expansion |
|---|---|
| `{a..e}` | `['a', 'b', 'c', 'd', 'e']` |
| `{e..a..2}` | `['e', 'c', 'a']` |
| `{a..e..-2}` | `['a', 'c', 'e']` |
| `{a..z..13}` | `['a', 'n']` |
| `{z..x}` | `['z', 'y', 'x']` |
| `{A..C}` | `['A', 'B', 'C']` |

Between `Z` (90) and `a` (97) lie `[ \ ] ^ _` and the backquote; see [section 9.3](#93-letter-sequences-across-the-case-gap).

### 6.3 Bodies that are not valid sequences

| Body | Why |
|---|---|
| `1..a`, `a..1` | mixed types |
| `aa..c`, `ab..c` | an endpoint is not one letter or an integer |
| `1.5..3`, `0x1..3`, `-a..c`, `--1..3`, `+-1..3` | not an integer |
| `1..2..x`, `1..2..`, `1..3..+`, `1..3..-`, `1..3..1.5`, `1..2..3..4` | bad or extra increment |
| `..2`, `1..`, `..`, `...`, `1...3` | missing endpoint |
| `\a..c`, `1..\3`, `1\0..12` | contains an escape |

Whether such a group is then skipped whole or gives up only its brace is decided by [4.3](#43-sequence-like-bodies), and
matters only when something after the `{` could still expand.

## 7. Putting a word together

The expansion of a text is defined recursively:

1. Find the text's first brace expression ([section 4](#4-finding-a-brace-expression)). If there is none, the expansion
   is the text itself, as one word.
2. Otherwise let `P` be the preamble, `Q` the postamble. The **middles** are:
   - for a comma list, the expansions of its alternatives, concatenated in order (each alternative expanded as a text of
     its own);
   - for a sequence expression, its terms (they contain no further braces).
3. Expand `Q` as a text of its own; its start is a restart position.
4. The result is, for each middle `m` in order and, inside that, for each word `q` of `Q`'s expansion in order, the word
   `P + m + q`.

So the leftmost expression varies slowest. The preamble never contains an expression bash expands (it holds only
failed candidates and other text), and a word that an expansion forms is never searched again for braces.

| Word | Expansion |
|---|---|
| `{a,b}{c,d}` | `['ac', 'ad', 'bc', 'bd']` |
| `a{,b}{,c}` | `['a', 'ac', 'ab', 'abc']` |
| `{a..c}{1..2}` | `['a1', 'a2', 'b1', 'b2', 'c1', 'c2']` |
| `x{a,{b,c}}y` | `['xay', 'xby', 'xcy']` |
| `a{b{c,d}e,f}g` | `['abceg', 'abdeg', 'afg']` |
| `{a,b{c,d}}` | `['a', 'bc', 'bd']` |
| `{{a,b},c}` | `['a', 'b', 'c']` |
| `{,{,{,}}}` | `['', '', '', '']` |
| `{a..{b,c}}` | `['{a..b}', '{a..c}']` (the formed `{a..b}` is not expanded again) |
| `{{a,b}..c}` | `['{a..c}', '{b..c}']` |
| `{a,b}c{d,e}f` | `['acdf', 'acef', 'bcdf', 'bcef']` |
| `{a}{b,c}` | `['{a}b', '{a}c']` |
| `a{b}c{d,e}` | `['a{b}cd', 'a{b}ce']` |

## 8. Escapes, parameters, substitutions and other characters

### 8.1 Escapes

An escaped character is literal: it never opens, closes or separates, and it breaks a `..` and a sequence endpoint. The
backslash stays in the output word.

| Word | Expansion |
|---|---|
| `{a,\,b}` | `['a', '\,b']` |
| `{a\,b}` | `['{a\,b}']` |
| `{a,\}b}` | `['a', '\}b']` |
| `{a,b\}` | `['{a,b\}']` |
| `\{a,b}` | `['\{a,b}']` |
| `{a,b}\{c,d}` | `['a\{c,d}', 'b\{c,d}']` |
| `{a,b}\\{c,d}` | `['a\\c', 'a\\d', 'b\\c', 'b\\d']` (`\\` is an escaped backslash) |
| `{a,\ b}` | `['a', '\ b']` |
| `$x{\a..c}` | `['$x{\a..c}']` |

### 8.2 Parameter references `${...}`

A live `$` directly followed by `{` begins a protected unit that runs to the `}` matching that `{`, counting nested
braces. Nothing inside it is brace syntax, and it counts as plain text for every rule in [section 4](#4-finding-a-brace-expression)
(it is never a candidate, never closes, its commas are not separators). In pattern form it is always `${NAME}`; bash
gives the same treatment to any `${...}`:

| Word | Expansion |
|---|---|
| `${x}{a,b}` | `['${x}a', '${x}b']` |
| `{a,${x}}` | `['a', '${x}']` |
| `${x}}{a,b}` | `['${x}}a', '${x}}b']` |
| `{a,${x}` | `['{a,${x}']` |
| `${x,y}{a,b}` (not pattern form) | `['${x,y}a', '${x,y}b']` |
| `{a,${u:-p,q}}` (not pattern form) | `['a', '${u:-p,q}']` |
| `${u:-x{}{p,q}}` (not pattern form) | `['${u:-x{}{p,q}}']` (nested braces are counted) |

An escaped `$` does not protect: `\${a,b}` → `['\$a', '\$b']`. A `$` directly before an escaped `{` protects nothing
either: `$\{a,b}` → `['$\{a,b}']`.

### 8.3 Substitutions `$(...)` and backquotes

A live `$` directly followed by `(` begins a protected unit running to the matching `)`. In pattern form it is always
`$()`. Bash also protects `$((...))` and backquoted text, which pattern form never contains (observed:
`{a,$(echo p,q)}` gives `a` and `p,q`; `` {a,`echo p,q`} `` gives `a` and `p,q`).

| Word | Expansion |
|---|---|
| `{a,b}$()` | `['a$()', 'b$()']` |
| `{a,$()}` | `['a', '$()']` |
| `$(){a,b}` | `['$()a', '$()b']` |

### 8.4 Other `$` forms

Any other `$` is plain text to brace expansion. Bash expands braces before it reads a parameter name, so the name can be
assembled by the expansion:

| Word | Expansion |
|---|---|
| `$HO{ME,X}` | `['$HOME', '$HOX']` |
| `{$,x}HOME` | `['$HOME', 'xHOME']` |
| `{a,$}` | `['a', '$']` |
| `{a,$}{b}` | `['a{b}', '${b}']` (the second word now holds a parameter reference) |
| `{a,$[1,2]}` | `['a', '$[1', '2]']` (bash's old `$[...]` arithmetic is not protected) |

### 8.5 Tilde and glob characters

`~`, `*`, `?`, `[` and `]` are plain text to brace expansion; tilde expansion and pathname expansion come later.
`~{a,b}` → `['~a', '~b']`; `{~,x}/p` → `['~/p', 'x/p']`; `{a,b}[c,d]` → `['a[c,d]', 'b[c,d]']` (square brackets
are not braces); `{a,b}*` → `['a*', 'b*']`.

### 8.6 Text outside pattern form

Bash also treats quoted strings (`'...'`, `"..."`, `$'...'`) like escaped characters, and a backslash at the very end of
a word as literal (`{a,b}\` gives `a\` and `b\`). An unterminated `${` or `$(` is a bash syntax error, so bash defines no
expansion for it; an implementation should treat the rest of the text from such a `$` as one protected unit, which makes
it plain text.

## 9. Word count, the limit and declined words

### 9.1 Counting

The number of words a text expands to follows the structure of [section 7](#7-putting-a-word-together):

- a text with no brace expression: 1;
- otherwise: (the sum of the counts of the alternatives, for a comma list; or the number of terms, for a sequence)
  multiplied by the count of the postamble.

Every count is at least 1, so the count of any part never exceeds the count of the whole. Counts can exceed 2^53 (for
example `{1..9223372036854775807}{1..9}`), so they must be computed with arbitrary precision or capped as soon as they
pass `limit`.

### 9.2 The limit

`braceExpansion(word, limit)` returns `undefined` exactly when the count is greater than `limit`. With `limit = 1024`:
`{1..1024}` gives 1024 words, `{1..1025}` gives `undefined`, `{a..z}{a..z}{a..z}` (17576 words) gives `undefined`,
`x{1..9223372036854775807}` gives `undefined`.

Bash itself, given `{1..9223372036854775807}`, prints `brace expansion: failed to allocate memory for
9223372036854775807 elements`; that failure is not part of the module's behavior.

### 9.3 Letter sequences across the case gap

When an expanded letter sequence has one endpoint in `A-Z` and the other in `a-z`, `braceExpansion` returns `undefined`
whatever the limit. Bash generates the characters between `Z` and `a` (`[`, `\`, `]`, `^`, `_` and the backquote) as
unquoted text, so they act on the later expansions: the backslash escapes the character after it, and the backquote
starts a command substitution. Pattern form cannot write such a word faithfully.

Observed bash output:

- `{X..b}` gives 11 words: `X`, `Y`, `Z`, `[`, an empty word (the lone backslash was removed as a quote), `]`, `^`, `_`,
  a backquote, `a`, `b`.
- `{Z..a}x` fails with ``bad substitution: no closing "`" in `x``.
- `{W..a..5}y` gives `Wy`, `y` (the generated backslash quoted the `y`), `ay`.

The rule applies only to sequences bash expands. `{A..b..x}` is not a valid sequence and stays literal; `{a..Z}`
inside `${...}` is never seen. The test vectors contain no word with an expanded mixed-case letter sequence.

## 10. Surprising bash behaviors

Each of these was observed on bash 5.3.15. All but item 11 are covered by the vectors.

1. **A `}` before any comma does not close.** `x{a}b,c}` → `['xa}b', 'xc']`; `x{a},b}` → `['xa}', 'xb']`;
   `x{{}},a}` → `['x{}}', 'xa']`.
2. **A leading `{}` is literal, but only at a restart position.** `{},z,}` → `['{},z,}']`, while `x{},z,}` →
   `['x}', 'xz', 'x']` and `${x}{},a}` → `['${x}}', '${x}a']`. Postambles start at a restart position:
   `{a,b}{},c}` → `['a{},c}', 'b{},c}']`.
3. **`..` before a closing brace sets nothing.** `x{a..}b,c}` → `['xa..}b', 'xc']`, but `x{..2}a,b}` is literal.
4. **A failed sequence is either skipped whole or gives up only its brace, depending on its shape** ([4.3](#43-sequence-like-bodies)).
   `{9{1..2}..cx}` → `['{9{1..2}..cx}']`, but `{9{c..d}..1x}` → `['{9c..1x}', '{9d..1x}']`.
5. **The shape test looks at the first `..` anywhere,** even inside nested braces, while the decision to test at all
   ([4.2](#42-trying-a-candidate)) looks only at depth 1. `x{{1..2}}a..b}c,d}` → `['x{1}a..b}c,d}', 'x{2}a..b}c,d}']`.
6. **Padding is triggered by a leading zero after an optional `-`, never after `+`, but a `+` counts toward the width.**
   `{+01..3}` → `['1', '2', '3']`, `{+01..03}` → `['001', '002', '003']`, `{-0..2}` → `['0', '1', '2']`,
   `{-00..2}` → `['000', '001', '002']`.
7. **The increment's sign is ignored and 0 means 1.** `{a..c..-1}` → `['a', 'b', 'c']`; `{1..3..0}` → `['1', '2', '3']`.
8. **64-bit limits are checked on the endpoints, the increment and the span.** `{-9223372036854775808..0..9223372036854775807}`
   is literal (span 2^63), `{-9223372036854775808..-1..9223372036854775807}` gives two words.
9. **Formed text is never expanded again.** `{a..{b,c}}` → `['{a..b}', '{a..c}']`; `{a,$}{b}` forms `${b}`.
10. **Empty words.** `{,}` produces two empty words; bash then drops unquoted empty words from a command line, so
    `printf '%s|' {,}` prints nothing. The module keeps them.
11. **Mixed-case letter ranges emit live backslashes and backquotes** ([9.3](#93-letter-sequences-across-the-case-gap)).
12. **`$[` is not protected**: `{a,$[1,2]}` splits inside the brackets.
13. **Brace expansion runs before parameter expansion**, so `$HO{ME,X}` reads `$HOME` and `$HOX`, and `$x{a,b}` reads
    `$xa` and `$xb`.

## 11. `braceCover`

`braceCover` is specified by behavior; it is not part of bash. It returns a glob whose `*` stands for any run of
characters within one path segment, such that every word of the expansion matches it, or `undefined` when no such glob
is safe. The caller matches the cover with brace expansion off, so `{` and `}` left in it are literal.

### 11.1 The top-level expressions

The **top-level expressions** of a word are found by applying [section 4](#4-finding-a-brace-expression) to the word,
then to that expression's postamble, then to the next postamble, and so on: exactly the expressions that step 1 of
[section 7](#7-putting-a-word-together) finds at the outermost level. Expressions inside alternatives are not top-level.
For example the top-level expressions of `a{b,c{d..z}}e{1..3}` are `{b,c{d..z}}` and `{1..3}`; `{a{b,c}}` has the single
top-level expression `{b,c}` (the outer braces are text); `{a,b}{},c}` has only `{a,b}`.

### 11.2 The cover

The cover is the word with each top-level expression replaced by `*`, every other character kept exactly as written
(escapes, `${NAME}`, `$()`, `~` and literal braces included). A word with no top-level expression has the word itself as
its cover and `dot` false.

Process the top-level expressions from left to right. For each, let:

- **cover so far**: the cover text built up to this expression (earlier expressions already replaced by `*`);
- **outputs**: the words the expression can produce: for a comma list, every word of every alternative's expansion; for
  a sequence, its terms;
- **may produce a dot**: some output contains `.`;
- **may produce empty**: some output is the empty string (for a comma list, some alternative expands to the empty
  string; a sequence never does);
- **before**: the part of the cover so far after its last `/` (all of it when it has none);
- **after**: the part of the original word from just after the expression's closing `}` up to the next `/` or the end.

The result is `undefined` when, for any top-level expression:

1. some output contains one of `/`, `~`, `$`, `\`, `*`, `?`, `[`, `]` or a backquote (outputs are in pattern form, so an
   escaped character contributes its backslash, and `${NAME}` and `$()` contribute `$`); or
2. its outputs cannot be determined: the expression, or any expression bash expands inside it, is a letter sequence
   with endpoints of different case ([9.3](#93-letter-sequences-across-the-case-gap)); or
3. the cover so far ends with a live `$` followed by a name (`[A-Za-z_][A-Za-z0-9_]*`, all live characters), or with a
   live `$` alone: the expression would extend a variable name; or
4. `before` consists only of `.` and `*` characters (or is empty), and `after` either contains a `{` (any `{`
   character) or consists only of `.` characters (or is empty), and the expression may produce a dot or may produce
   empty: the segment could become empty, `.` or `..`, which a `*` must not stand for; or
5. the path segment holding the expression (in the original word, from the `/` before it, or the start, to the next
   `/`, or the end) contains a live `[` or `]` outside the expression: the expanded words are globs whose bracket
   expression may hold the expression's output (`x[{a,b{1..2000}}]` gives `x[a]`, which matches `xa`), while the cover
   would read the bracket as a class around `*`, so files the expansion reaches could fall outside it.

Otherwise `dot` is true when, for at least one top-level expression, `before` consists only of `*` characters (or is
empty), and either the expression may produce a dot, or it may produce empty and `after` starts with `.`. The `*` must
then be allowed to match a leading dot.

"Characters in the outputs" and "may produce empty" can be computed from the structure, without listing the words: each
part of an alternative (its literal text and each nested expression's outputs) appears in at least one output word, and
an alternative expands to the empty string exactly when its text, after removing the expressions bash expands in it, is
empty and each of those expressions may produce empty.

### 11.3 Examples

Defined covers:

| Word | Cover | `dot` |
|---|---|---|
| `f{1..2000}.txt` | `f*.txt` | false |
| `a{b,c{d..z}}e` | `a*e` | false |
| `src/{a..z}{a..z}{a..z}.ts` | `src/***.ts` | false |
| `x/a{a..z}{a..z}{a..z}` | `x/a***` | false |
| `~/.damocles/pi/agent/{a{1..2000},auth}.json` | `~/.damocles/pi/agent/*.json` | false |
| `d{1..2000}/x{1..2000}` | `d*/x*` | false |
| `{a{1..2000},.mcp}.json` | `*.json` | true (may produce a dot, `before` empty) |
| `{,a{1..2000}}.json` | `*.json` | true (may produce empty, `after` starts with `.`) |
| `x{,a{1..2000}}.json` | `x*.json` | false (`before` is `x`) |
| `.{a,b{1..2000}}` | `.*` | false |
| `{a,b{1..2000}}.{c,d}` | `*.*` | false |
| `{,b{1..2000}}.c` | `*.c` | true |
| `${HOME}/{a,b{1..2000}}` | `${HOME}/*` | false |
| `\$HO{ME,X{1..2000}}` | `\$HO*` | false (the `$` is escaped) |
| `{a,b}{},c}` | `*{},c}` | false |
| `[ab]/x{1..2000}` | `[ab]/x*` | false (the bracket is in another segment) |
| `abc` | `abc` | false |

No cover (`undefined`):

| Word | Rule |
|---|---|
| `~/{x{1..2000},.damocles/pi/agent}/auth.json` | 1: an output contains `/` |
| `{x{1..2000},~}/.damocles/pi/agent/auth.json` | 1: `~` |
| `{x{1..2000},${HOME}}/.damocles/pi/agent/auth.json` | 1: `$` |
| `x{a\,b,c{1..2000}}` | 1: `\` |
| `~/.damocles/pi/agent/auth.jso{Z..a}n]` | 2 (and 1: `[`, `\`, `]`) |
| `a{Z..a..7}b` | 2 |
| `$HO{ME,X{1..2000}}/.damocles/pi/agent/auth.json` | 3: the cover so far ends with `$HO` |
| `~/{x{1..2000},.damocles}/pi/agent/auth.json` | 4: may produce a dot, `before` and `after` empty |
| `{x{1..2000},..}/.damocles/pi/agent/auth.json` | 4 |
| `.{.,x{1..2000}}/{.,y}damocles/pi/agent/auth.json` | 4: `before` is `.` |
| `{x{1..2000},.}{,y}/a` | 4: `after` (`{,y}`) contains `{` |
| `x/{,a{1..2000}}/y` | 4: may produce empty |
| `{,b{1..2000}}.{c,d}` | 4: may produce empty, `after` contains `{` |
| `{a,b{1..2000}}{c,.d}` | 4: second expression, `before` is `*` |
| `x[{a,b{1..2000}}]` | 5: a live `[` and `]` share the expression's segment |
| `d/[ab]{c,e{1..2000}}` | 5: a live `[` before the expression in its segment |

## 12. Test vectors

`src/core/pi-session/__tests__/bash-braces.vectors.json` is a JSON array of objects `{ "word": string, "expansion":
string[] }`. Each `expansion` is what bash 5.3.15 produced for `word` by brace expansion alone, in order, with empty
words kept, in pattern form. For every vector:

- `braceExpansion(word, limit)` must equal `expansion` whenever `limit >= expansion.length`, and must be `undefined`
  whenever `limit < expansion.length`.

The file holds 2,931 vectors: 531 hand-picked words that exercise every rule of this document (grouped in the generator
by section) and 2,400 random words. Every word is in pattern form. No word expands a letter sequence across the case gap
([9.3](#93-letter-sequences-across-the-case-gap)), and no random word expands to more than 120 words (the largest
expansion in the file has 104). Words outside pattern form, such as `${x,y}{a,b}`, are documented in
[section 8](#8-escapes-parameters-substitutions-and-other-characters) instead.

Regenerate with `node scripts/generate-brace-vectors.ts` (fixed seed; the output depends only on the seed and the bash
version). `BRACE_VECTORS_BASH` names another bash binary by absolute path; the default is
`C:\Program Files\Git\usr\bin\bash.exe` on Windows and `/bin/bash` elsewhere.

## 13. Provenance

### 13.1 Sources

- GNU Bash Reference Manual, section 3.5.1 "Brace Expansion",
  https://www.gnu.org/software/bash/manual/html_node/Brace-Expansion.html (fetched 2026-11-29): the general form,
  nesting, left-to-right order, sequence expressions, zero padding, the `${` exclusion, and "incorrectly formed brace
  expansion is left unchanged".
- GNU Bash Reference Manual, section 3.5 "Shell Expansions",
  https://www.gnu.org/software/bash/manual/html_node/Shell-Expansions.html (fetched 2026-11-29): brace expansion runs
  before tilde, parameter, arithmetic and command expansion, word splitting, pathname expansion and quote removal.
- Black-box runs of GNU bash 5.3.15(2)-release (x86_64-pc-cygwin), the bash of Git for Windows at
  `C:\Program Files\Git\usr\bin\bash.exe`, on 2026-11-29. Every rule in sections 4 to 10 that the manual does not
  state was found this way, by printing the arguments bash passes to a function after expanding a word.
- `src/core/pi-session/__tests__/bash-braces.test.ts`: the module's expected contract (`braceExpansion` and
  `braceCover` cases) and 42 observed bash expansions, all of which agree with the vectors except `${x,y}{a,b}`, which is
  not pattern form and is covered in [8.2](#82-parameter-references--).
- `src/core/pi-session/readonly-shell.ts` (`parseShellStructure`, `ShellRedirect.pattern`, `PATTERN_SPECIAL`) and
  `src/core/pi-session/control-file-gate.ts` (`TextScan.patternWord`, `PATTERN_PIECE`, `MAX_BRACE_WORDS`): what pattern
  form contains and how the two functions are called.

No bash source code, port or derivative of it, and no earlier implementation of this module, was consulted.

### 13.2 The harness

`scripts/generate-brace-vectors.ts` runs one bash process per pass, reading a script on standard input, with
`--noprofile --norc`, `LC_ALL=C.UTF-8`, `set -f +H +u` (no pathname expansion, no history expansion),
`shopt -u extglob nullglob failglob nocaseglob` and `IFS` unset. Each word is the argument list of a function that
prints its argument count and arguments separated by NUL characters, so bash's output is exactly the list of words it
made.

Bash cannot be stopped after brace expansion, so the **vector run** gives it each word with every part that a later
expansion would change replaced by a private-use character that bash treats as plain text, and maps them back
afterwards:

| Pattern form | Given to bash | Read back as |
|---|---|---|
| `\c` | `\` then a tag character T(c) (one per distinct `c`, from U+E100) | T(c) (quote removal drops the `\`) → `\c` |
| `${NAME}` | one tag character (from U+E400) | → `${NAME}` |
| `$()` | U+E001 | → `$()` |
| any other `$` | U+E002 | → `$` |
| `~` | U+E003 | → `~` |
| a `#` at the start of the word | `\#` (so bash reads no comment) | `#` |
| end of the word | U+E000 appended | stripped; keeps an empty word from being dropped |

The escape tag keeps the backslash in front of the character, so bash still sees an escaped character in the same
place; only the character's identity changes, and brace expansion treats every escaped character as plain text. The
other tags replace text that brace expansion treats as one unit of plain text, which the replay below verifies. The
appended character cannot change which braces match because it follows the whole word; a prepended one would, because
of the leading-`{}` rule ([4.1](#41-the-search)), which is how that rule was found.

The **replay** then checks the vector run against bash with the `$` forms and escapes written normally. Every variable
named in the outputs is set to its own tag character, `$()` becomes `$(c)` for a function `c` printing a tag, and
nothing is appended. For each word, the expected result is the vector run's words with their escapes removed, their
`${NAME}`, `$NAME` and `$()` replaced by the tags, and empty words dropped; bash's output must equal it exactly. Words
the replay cannot model are not replayed: those whose outputs place a `$` before a digit, a special parameter character,
`[`, `{` or `(` that bash would expand differently, those with escaped newlines, and those naming bash's own variables.
Of the 2,931 vectors, 2,847 were replayed with no mismatch. `~` stays a tag in the replay.

The rule set of sections 4 to 9 was additionally checked against two larger runs of the same generator with other
seeds (15,000 and 20,000 random words, each with the rule words): bash's output agreed with these rules for every word.
The check used a throwaway model written from this document alone and deleted afterwards; it is not part of the
repository. The same model applied [section 11](#11-bracecover) to the 20,531-word run: every expanded word matched its
cover (as a glob with `dot` as given, `{` and `}` literal) and no cover's `*` stood for an empty, `.` or `..` segment,
over 9,988 defined covers, and every `braceCover` case in the test file came out as the test expects.

### 13.3 Hand-checked harness examples

Tags are written as `<U+XXXX>`.

| Run | Bash was given | Bash printed | Mapped back |
|---|---|---|---|
| vector | `{a,\<U+E100>b}<U+E000>` (word `{a,\,b}`) | `a<U+E000>`, `<U+E100>b<U+E000>` | `a`, `\,b` |
| replay | `{a,\,b}` | `a`, `,b` | expected `a`, `,b` |
| vector | `{,a}<U+E000>` | `<U+E000>`, `a<U+E000>` | `''`, `a` |
| replay | `{,a}` | `a` | expected `a` (empty dropped) |
| vector | `<U+E002>HO{ME,X}<U+E000>` (word `$HO{ME,X}`) | `<U+E002>HOME<U+E000>`, `<U+E002>HOX<U+E000>` | `$HOME`, `$HOX` |
| replay | `$HO{ME,X}` with `HOME=<U+E800>`, `HOX=<U+E801>` | `<U+E800>`, `<U+E801>` | expected the same |
| vector | `{a,<U+E400>}b<U+E000>` (word `{a,${x}}b`) | `ab<U+E000>`, `<U+E400>b<U+E000>` | `ab`, `${x}b` |
| replay | `{a,${x}}b` with `x=<U+E802>` | `ab`, `<U+E802>b` | expected the same |
| vector | `{a,b}<U+E001><U+E000>` (word `{a,b}$()`) | `a<U+E001><U+E000>`, `b<U+E001><U+E000>` | `a$()`, `b$()` |
| replay | `{a,b}$(c)`, `c` printing `<U+E004>` | `a<U+E004>`, `b<U+E004>` | expected the same |
| vector | `{},z,}<U+E000>` | `{},z,}<U+E000>` | `{},z,}` |
| prefixed (rejected design) | `<U+E000>{},z,}` | `<U+E000>}`, `<U+E000>z`, `<U+E000>` | wrong: the prefix moved `{}` off the word's start |
| replay | `{},z,}` | `{},z,}` | expected the same |

Bash's treatment of the `$` forms was also checked directly with real variables (`x=Q`):
`${x,y}{a,b}` → `Qa Qb`; `${u:-x{}{p,q}}` → `x{{p,q}}` (one word); `{a,$(echo p,q)}` → `a`, `p,q`;
`` {a,`echo p,q`} `` → `a`, `p,q`; `{a,$((1,{2,3}))}` fails with an arithmetic error on `1,{2,3}` (protected);
`{a,$[1,2]}` fails with `no closing ']' in $[1` (not protected); `{~,x}` with `HOME=/h` → `/h`, `x`.
