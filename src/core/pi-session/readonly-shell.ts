/**
 * readonly-shell.ts — Provably read-only shell command classifier (SECURITY-CRITICAL).
 *
 * Leaf module (imports NOTHING from pi-session, same discipline as `plan-mode-guidance.ts`) so the
 * permission gate and tests can use it without an import cycle.
 *
 * Purpose: in plan mode and for a read-only agent (a subagent with no write tool, a team reviewer) a
 * provably read-only shell command runs with no prompt while any other asks the user, and the
 * checkpoint baseline wait skips proven reads in every mode. Every caller reaches it through `provenReadOnlyShell`
 * (proven-shell.ts), which adds the PowerShell PATH check. It FAILS CLOSED at every stage — any
 * command that is not POSITIVELY recognized as read-only gets a not-read-only verdict, which the gate routes to the approval flow.
 * Every disputed classification resolves toward not-read-only.
 *
 * Trust boundary: the adversary is the MODEL'S COMMAND STRING, not the user's machine configuration.
 * Git commands may invoke user-configured helpers (pager, textconv, fsmonitor) — trusted because the
 * model cannot change that config in plan mode or as a read-only agent without a shell command passing
 * the approval flow (which YOLO approves). The classifier's job is to keep the model from mutating state, executing
 * arbitrary programs, opening network paths or reading environment secrets without approval.
 */

import { leavesLocalDrives } from '../network-fs';
import { psPathSegment } from './ps-wildcard';

export type ShellKind = 'bash' | 'powershell';

export type ReadOnlyVerdict =
  /**
   * commandNames: under PowerShell, every command name PowerShell looks up for the command, a PATH script included; under bash,
   * none. drives: the letters, upper case and sorted, of every drive the command may open or move to, which only Windows can place
   * (`provenReadOnlyShell`). home: the command opens or moves to the shell's home folder.
   */
  | { readOnly: true; commandNames: readonly string[]; drives: readonly string[]; home: boolean }
  | { readOnly: false; reason: string }; // reason = category text, e.g. "redirection (`>`) is not allowed"

export interface ShellCheckContext {
  /** Hosts a network path may name (`networkPathHost` of each open project folder and working folder spelling). */
  readonly allowedNetworkHosts: ReadonlySet<string>;
}

/** Convenience DENY constructor keeps the reason strings terse and consistent at the call sites. */
function deny(reason: string): ReadOnlyVerdict {
  return { readOnly: false, reason };
}

const ALLOW: ReadOnlyVerdict = { readOnly: true, commandNames: [], drives: [], home: false };

// ---------------------------------------------------------------------------
// Command rule table (declarative; shared shape so Slice 3 can reuse it for PowerShell).
// ---------------------------------------------------------------------------

type CommandRule =
  | { kind: 'always' }
  | {
      kind: 'flagGated';
      /** Exact flag tokens AND `flag=`-joined prefixes (so `--output` bans `--output` and `--output=x`). */
      bannedFlags: readonly string[];
      /** Letters matched INSIDE single-dash clusters (`-zo` trips on 'o'). Cluster-style tools only. */
      bannedShortLetters?: readonly string[];
    }
  | { kind: 'exactArgs'; allowed: readonly (readonly string[])[] }
  | { kind: 'git' }
  | { kind: 'sedPrint' }
  | { kind: 'date' };

/**
 * The bash allowlist. Every entry documents WHY it is safe and WHAT is banned. A command absent from
 * this table is denied by stage 3 (unknown token). `always` entries are pure readers that cannot mutate
 * state or execute another program; `flagGated` entries are readers with a narrow exec/write escape hatch
 * closed by banning specific flags; `exactArgs` entries are interpreters allowed ONLY for version probes;
 * `git` routes to the dedicated subcommand walker; `sedPrint` admits only `sed -n` with a print-only script.
 */
const BASH_RULES: ReadonlyMap<string, CommandRule> = new Map<string, CommandRule>([
  // Pure readers — safe ONLY because stage 1 structurally bans all redirection/substitution, so none of
  // these can be turned into a writer (`echo x > f`) or an executor (`cat $(evil)`). None spawns another
  // program or mutates the filesystem given a plain argument list.
  ['cat', { kind: 'always' }],
  ['ls', { kind: 'always' }],
  ['pwd', { kind: 'always' }],
  ['head', { kind: 'always' }],
  ['wc', { kind: 'always' }],
  ['stat', { kind: 'always' }],
  ['which', { kind: 'always' }],
  ['du', { kind: 'always' }],
  ['df', { kind: 'always' }],
  ['whoami', { kind: 'always' }],
  ['uname', { kind: 'always' }],
  ['basename', { kind: 'always' }],
  ['dirname', { kind: 'always' }],
  ['realpath', { kind: 'always' }],
  ['readlink', { kind: 'always' }],
  ['grep', { kind: 'always' }],
  ['cut', { kind: 'always' }],
  ['tr', { kind: 'always' }],
  ['cmp', { kind: 'always' }],
  ['nl', { kind: 'always' }],
  ['sha256sum', { kind: 'always' }],
  ['md5sum', { kind: 'always' }],
  ['echo', { kind: 'always' }],

  // More stdout-only readers. Each takes an input operand and writes nothing: no output-file operand, no
  // exec hook, no in-place mode.
  ['column', { kind: 'always' }],
  ['paste', { kind: 'always' }],
  ['comm', { kind: 'always' }],
  ['tac', { kind: 'always' }],
  ['fold', { kind: 'always' }],
  ['expand', { kind: 'always' }],
  ['od', { kind: 'always' }],
  ['strings', { kind: 'always' }],
  ['rev', { kind: 'always' }],
  // `seq` is DELIBERATELY ABSENT — do not add it. `seq inf` / `seq 1 inf` emit forever, and pi's bash
  // tool has no default timeout, so the turn hangs until the user cancels: the same hang class `tail -f`
  // is banned for. It reads nothing, so it has no research use — its only value is GENERATING input,
  // which a read-only classifier has no reason to grant.

  // cd — changes the working directory for THIS command string only (each tool call spawns a fresh
  // shell). It cannot write and cannot execute another program. `$` is structurally banned so `cd $EVIL`
  // is impossible, and `segment()` classifies each `&&`/`|`/`;` segment independently, so `cd x && <cmd>`
  // gives `<cmd>` no RULE it lacked.
  //
  // It does, however, change what a later RELATIVE path resolves to, and the classifier does not track the
  // working folder, so every path screen must hold without it: `environRefusal` judges the last segment,
  // `cd` into a `proc` folder is refused, and a walk after a `cd` that left the working folder is refused
  // (`nativePathRefusal`).
  //
  // NOTE: `classifyPowershell` looks up the bash table FIRST, so this also allows `cd` in PowerShell,
  // where it aliases the read-only `Set-Location` — intended, and stated here because the entry lives
  // in the bash table.
  ['cd', { kind: 'always' }],

  // jq is DELIBERATELY ABSENT — do not add it. It predefines `$ENV` and an `env` builtin, so
  // `jq -n 'env'` dumps the process environment; single quotes make `$` literal to the stage-1 scan, so
  // the structural `$` ban does not stop `jq -n '$ENV'`. That is the same env-secret disclosure
  // `environRefusal` exists to block, and screening jq's program text means parsing a language —
  // the same reason `awk` is out.

  // sed — only `-n` with a script of print commands (`evalSedPrint`). Its other commands and options write
  // files (`w`, `s///w`, `-i`), run programs (`e`, `s///e`) or read a script from elsewhere (`-f`, `-e`).
  ['sed', { kind: 'sedPrint' }],

  // find — recurses and prints; its escape hatches all EXECUTE a program (`-exec`/`-execdir`/`-ok`/
  // `-okdir`) or WRITE (`-delete`, `-fls`, `-fprint*`). find options are single-dash WORDS, not clusters,
  // so match exact tokens (and the `-fprint*` family by prefix). No short-letter cluster scan.
  [
    'find',
    {
      kind: 'flagGated',
      bannedFlags: ['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fls', '-fprint', '-fprintf', '-fprint0'],
    },
  ],

  // sort — a reader except `-o/--output` (writes a file), `--compress-program` (executes an arbitrary
  // program to compress temp files) and `-T/--temporary-directory` (puts its temp files in a folder the model names,
  // where a killed sort leaves them). Ban the short letters `o` and `T` so clusters like `-zo` are caught.
  [
    'sort',
    {
      kind: 'flagGated',
      bannedFlags: ['--output', '--compress-program', '--temporary-directory'],
      bannedShortLetters: ['o', 'T'],
    },
  ],

  // rg (ripgrep) — a reader except its preprocessor/exec hooks: `--pre` runs a program per file,
  // `--pre-glob` scopes it, `--hostname-bin` runs a program to resolve the hostname.
  // `-z`/`--search-zip` runs gzip, xz, zstd and the other decompressors.
  [
    'rg',
    {
      kind: 'flagGated',
      bannedFlags: ['--pre', '--pre-glob', '--hostname-bin', '--search-zip'],
      bannedShortLetters: ['z'],
    },
  ],

  // file — `-C`/`--compile` writes a `.mgc` file; `-z`/`-Z` (`--uncompress`, `--uncompress-noreport`) run decompressors.
  ['file', { kind: 'flagGated', bannedFlags: ['--compile', '--uncompress', '--uncompress-noreport'], bannedShortLetters: ['C', 'z', 'Z'] }],

  // diff — `-l`/`--paginate` runs `pr` on the output (GNU and BSD).
  ['diff', { kind: 'flagGated', bannedFlags: ['--paginate'], bannedShortLetters: ['l'] }],

  // base64 — macOS and BSD `-o`/`--output` write the output file.
  ['base64', { kind: 'flagGated', bannedFlags: ['--output'], bannedShortLetters: ['o'] }],

  // printf — bash's builtin `-v NAME` assigns a shell variable, and `printf -v PATH <folder>` makes a later segment run that folder's programs.
  ['printf', { kind: 'flagGated', bannedFlags: [], bannedShortLetters: ['v'] }],

  // tail — a reader except FOLLOW mode (`-f`/`-F`/`--follow`), which never returns: pi's native bash tool
  // has NO default timeout, so a follow HANGS the turn until the user cancels. Ban the short letter `f`
  // so `-f` AND clusters like `-nf` are caught.
  [
    'tail',
    {
      kind: 'flagGated',
      bannedFlags: ['--follow'],
      bannedShortLetters: ['f', 'F'],
    },
  ],

  // uniq / xxd — readers whose SECOND positional operand is an OUTPUT file (`uniq in out`,
  // `xxd in out`). Handled by the positional-count check below (`SECOND_POSITIONAL_WRITES`), modeled
  // here as flagGated with no banned flags so they reach it.
  ['uniq', { kind: 'flagGated', bannedFlags: [] }],
  ['xxd', { kind: 'flagGated', bannedFlags: [] }],

  // tree — a reader except `-o file`, which writes the listing to a file, and `-R`, which runs tree again in each folder with
  // `-o 00Tree.html`. Ban short letters `o` and `R`.
  ['tree', { kind: 'flagGated', bannedFlags: [], bannedShortLetters: ['o', 'R'] }],

  // date — a reader except `-s/--set` and an operand not starting with `+`, which SET the system clock (`evalDate`).
  ['date', { kind: 'date' }],

  // Interpreters — allowed ONLY as a version probe. Any other argument executes a script/expression; python's `-v` is
  // verbose mode, which runs the program it reads from stdin (`echo '...' | python -v`).
  ['node', { kind: 'exactArgs', allowed: [['--version'], ['-v'], ['-V']] }],
  ['python', { kind: 'exactArgs', allowed: [['--version'], ['-V']] }],
  ['python3', { kind: 'exactArgs', allowed: [['--version'], ['-V']] }],

  // git — routed to the dedicated subcommand walker (read-only subcommands only).
  ['git', { kind: 'git' }],
]);

/**
 * What a command does with each word it is given (docs/permissions.md "Control files"). `path`: a file it may open. `data`:
 * text it never opens. `code`: a program it runs. `shell`: bash code it runs. `folder`: the folder a wrapper runs its
 * command in (`env -C`), which `wrapping` gives.
 */
export type ArgumentRole = 'path' | 'data' | 'code' | 'shell' | 'folder';

interface OptionRole {
  /** The option takes a value, attached or as the next word, with this role. */
  readonly value?: ArgumentRole;
  /** The option takes no value but may have a data value attached after `=` (`--color=auto`). */
  readonly attached?: true;
  /** The first operand's role once the option is given (`grep -e` makes it a file, `bash -c` code). */
  readonly first?: ArgumentRole;
  /** The role of every operand once the option is given (`pwsh -Command`). */
  readonly rest?: ArgumentRole;
  /** Every later word is an operand (`python -c`). */
  readonly ends?: true;
  /** The command reads below a folder it is given once this option is given (`grep -r`), or once its value is this (`grep -d recurse`). */
  readonly deep?: true | string;
  /** Its value is the folder the command runs in (`git -C`), which a subcommand that reads only history (`CommandRoles.history`) never walks. */
  readonly chdir?: true;
  /** Given, a git subcommand reads its work tree's files (`git add -A`), or none at all (`git add -n`) (`CommandRoles.workTree`). */
  readonly workTree?: boolean;
}

interface CommandRoles {
  readonly operands: ArgumentRole;
  /** The first operand's role while no option's `first` changes it. */
  readonly firstOperand?: ArgumentRole;
  /** Every option it takes; absent when it reads every word as an operand. An option not listed makes its words unknown. */
  readonly options?: Readonly<Record<string, OptionRole>>;
  /** Its options end at its first operand, as a shell's and an interpreter's do; otherwise they may follow operands. */
  readonly optionsEndAtOperand?: true;
  /** Its subcommands, named by its first operand; any other first operand makes its words unknown. */
  readonly subcommands?: Readonly<Record<string, CommandRoles>>;
  /** What it does with its standard input; unknown when absent. */
  readonly stdin?: ArgumentRole;
  /** Only this shell runs a command of this name. */
  readonly dialect?: ShellKind;
  /** Its options are PowerShell parameters: one dash, any case, a value attached after `:`. */
  readonly parameters?: true;
  /** A word starting with `+` is an option too, its letters read as the `-` option's (`bash +x`, `+o posix`). */
  readonly plusOptions?: true;
  /** A PowerShell cmdlet, which gets its arguments as PowerShell parsed them, never as a command line. */
  readonly cmdlet?: true;
  /** It opens each path as one file and reads nothing below a folder it names, which it refuses ("Is a directory"), unless an option is `deep`. */
  readonly shallow?: true;
  /** It reads the history of the repository its folder lies in, never a work tree file: its operands are revisions and pathspecs. */
  readonly history?: true;
  /**
   * A git subcommand that copies files of its work tree into the repository, which no word names: `always`, or only once an
   * option's `workTree` is given. A `path` operand bounds it to that pathspec, unless the pathspec is a pattern or carries magic
   * (`'*.json'`, `:/`), which git matches below every folder of the work tree.
   */
  readonly workTree?: 'always' | 'forced';
  /**
   * It stores its data words where a later command can read them back: a commit, tag, merge or stash message, an issue's, pull
   * request's or merge request's text, comment or review. Its modes that store nothing (`git tag -l`) are not told apart, which
   * errs only toward blocking.
   */
  readonly keeps?: true;
}

const FLAG: OptionRole = {};
const DATA_VALUE: OptionRole = { value: 'data' };
const PATH_VALUE: OptionRole = { value: 'path' };

function optionTable(...groups: ReadonlyArray<readonly [OptionRole, string]>): Readonly<Record<string, OptionRole>> {
  return Object.fromEntries(groups.flatMap(([role, names]) => names.split(' ').map((name) => [name, role])));
}

const DATA_ONLY: CommandRoles = { operands: 'data' };
const PATHS_ONLY: CommandRoles = { operands: 'path' };
const PATHS_FROM_STDIN: CommandRoles = { operands: 'path', stdin: 'data' };

const SHELL_ROLES: CommandRoles = {
  operands: 'path',
  optionsEndAtOperand: true,
  plusOptions: true,
  stdin: 'shell',
  options: optionTable(
    [{ first: 'shell' }, '-c'],
    [DATA_VALUE, '-o -O'],
    [PATH_VALUE, '--rcfile --init-file'],
    [FLAG, '-e -x -u -v -n -i -l -s -a -b -f -h -k -m -p -t -B -C -E -H -P -T -r --norc --noprofile --posix --login --noediting --restricted --verbose'],
  ),
};

// The shells whose `-c` text and options read as bash's, csh and tcsh included, whose text the check reads as bash text.
const POSIX_SHELLS = ['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash', 'mksh', 'lksh', 'oksh', 'pdksh', 'ksh93', 'yash', 'posh', 'rbash', 'csh', 'tcsh'];

// fish 3: `-c` and `-C` each take the text they run as their value, and may be given more than once.
const FISH_ROLES: CommandRoles = {
  operands: 'path',
  optionsEndAtOperand: true,
  stdin: 'shell',
  options: optionTable(
    [{ value: 'shell' }, '-c --command -C --init-command'],
    [PATH_VALUE, '-o --debug-output -p --profile --profile-startup'],
    [DATA_VALUE, '-d --debug -f --features'],
    [FLAG, '-i --interactive -l --login -n --no-execute -N --no-config -P --private -v --version -h --help --print-rusage-self --print-debug-categories'],
  ),
};

const PYTHON_ROLES: CommandRoles = {
  operands: 'path',
  optionsEndAtOperand: true,
  stdin: 'code',
  options: optionTable(
    [{ value: 'code', ends: true }, '-c'],
    [{ value: 'data', ends: true }, '-m'],
    [DATA_VALUE, '-W -X'],
    [FLAG, '-B -b -d -E -h -i -I -O -q -s -S -u -v -V -x -P --version --help'],
  ),
};

const PERL_ROLES: CommandRoles = {
  operands: 'path',
  optionsEndAtOperand: true,
  stdin: 'code',
  options: optionTable([{ value: 'code' }, '-e -E'], [PATH_VALUE, '-I'], [DATA_VALUE, '-M -m -r'], [FLAG, '-n -p -l -a -w -s -c -v']),
};

const PWSH_ROLES: CommandRoles = {
  operands: 'path',
  optionsEndAtOperand: true,
  stdin: 'code',
  parameters: true,
  options: optionTable(
    [{ rest: 'code', ends: true }, '-command -c'],
    [{ value: 'path', ends: true }, '-file -f'],
    [PATH_VALUE, '-workingdirectory -wd'],
    [DATA_VALUE, '-executionpolicy -ep -outputformat -of -inputformat -if -windowstyle -configurationname'],
    [FLAG, '-noprofile -nop -noninteractive -nologo -noexit -mta -sta'],
  ),
};

const GREP_ROLES: CommandRoles = {
  operands: 'path',
  firstOperand: 'data',
  stdin: 'data',
  shallow: true,
  options: optionTable(
    [{ value: 'data', first: 'path' }, '-e --regexp'],
    [{ value: 'path', first: 'path' }, '-f --file'],
    [PATH_VALUE, '--exclude-from'],
    [DATA_VALUE, '-m --max-count -A -B -C --after-context --before-context --context -D --devices --include --exclude --exclude-dir --label --binary-files'],
    [{ value: 'data', deep: 'recurse' }, '-d --directories'],
    [{ deep: true }, '-r -R --recursive --dereference-recursive'],
    [FLAG, '-E -F -G -P -i -y -w -x -z -s -v -V -b -H -h -n -T -u -Z -o -q -L -l -c -a -I -U -0 -1 -2 -3 -4 -5 -6 -7 -8 -9'],
    [FLAG, '--extended-regexp --fixed-strings --basic-regexp --perl-regexp --ignore-case --no-ignore-case --word-regexp --line-regexp --null-data --no-messages --invert-match --version --help --byte-offset --line-number --with-filename --no-filename --initial-tab --null --only-matching --quiet --silent --files-with-matches --files-without-match --count --text --line-buffered'],
    [{ attached: true }, '--color --colour'],
  ),
};

const RG_ROLES: CommandRoles = {
  operands: 'path',
  firstOperand: 'data',
  stdin: 'data',
  options: optionTable(
    [{ value: 'data', first: 'path' }, '-e --regexp'],
    [{ value: 'path', first: 'path' }, '-f --file'],
    [{ first: 'path' }, '--files'],
    [PATH_VALUE, '-g --glob --iglob --ignore-file'],
    [DATA_VALUE, '-t --type -T --type-not --type-add --type-clear -E --encoding -m --max-count -A -B -C --after-context --before-context --context -j --threads -M --max-columns -r --replace -d --max-depth --maxdepth --max-filesize --sort --sortr --colors --color --context-separator --path-separator --engine --dfa-size-limit --regex-size-limit --field-match-separator --field-context-separator --hyperlink-format'],
    [FLAG, '-i -s -S -w -x -v -c -l -n -N -H -I -u -U -F -o -q -a -0 -p -L -P -z'],
    [FLAG, '--hidden --no-ignore --no-ignore-vcs --no-ignore-parent --no-ignore-dot --no-ignore-global --no-ignore-exclude --no-ignore-files --json --vimgrep --count --count-matches --stats --trim --no-heading --heading --line-number --no-line-number --column --no-column --follow --multiline --multiline-dotall --pcre2 --smart-case --ignore-case --case-sensitive --fixed-strings --word-regexp --line-regexp --invert-match --files-with-matches --files-without-match --only-matching --passthru --passthrough --no-messages --no-config --null --null-data --binary --text --byte-offset --crlf --pretty --quiet --unrestricted --no-filename --with-filename --one-file-system --version --help --sort-files --no-require-git --glob-case-insensitive --line-buffered --block-buffered --include-zero --no-unicode --search-zip'],
  ),
};

// A message that names a file is data; the file a message is read from is a path.
const GIT_MESSAGE: Readonly<Record<string, OptionRole>> = optionTable([DATA_VALUE, '-m --message'], [PATH_VALUE, '-F --file']);

const STASH_OPTIONS: Readonly<Record<string, OptionRole>> = optionTable(
  [DATA_VALUE, '-m --message'],
  // stashes the index alone, whose files the repository already holds
  [{ workTree: false }, '-S --staged'],
  [FLAG, '-p --patch -k --keep-index --no-keep-index -u --include-untracked -a --all -q --quiet --index'],
);

// `git stash` alone is `git stash push`; `save` and `create` take a message, never a pathspec.
const STASH_ROLES: CommandRoles = {
  operands: 'path',
  workTree: 'always',
  keeps: true,
  options: STASH_OPTIONS,
  subcommands: {
    push: { operands: 'path', workTree: 'always', keeps: true, options: STASH_OPTIONS },
    save: { operands: 'data', workTree: 'always', keeps: true, options: STASH_OPTIONS },
    create: { operands: 'data', workTree: 'always', keeps: true },
    // its message goes into the stash reflog, which `git stash list` prints
    store: { operands: 'path', keeps: true, options: STASH_OPTIONS },
    ...Object.fromEntries(['list', 'show', 'pop', 'apply', 'drop', 'clear', 'branch'].map((name): [string, CommandRoles] => [name, { operands: 'path', options: STASH_OPTIONS }])),
  },
};

const GIT_ROLES: CommandRoles = {
  operands: 'path',
  optionsEndAtOperand: true,
  options: optionTable(
    [{ value: 'path', chdir: true }, '-C'],
    [PATH_VALUE, '--git-dir --work-tree --exec-path'],
    [{ value: 'code' }, '-c'],
    [DATA_VALUE, '--namespace --config-env'],
    [FLAG, '--no-pager -P -p --paginate --bare --no-replace-objects --literal-pathspecs --glob-pathspecs --noglob-pathspecs --icase-pathspecs --no-optional-locks'],
  ),
  subcommands: {
    log: {
      operands: 'data',
      history: true,
      options: optionTable(
        [DATA_VALUE, '-n --max-count --skip --since --after --until --before --author --committer --grep --encoding -S -G -L --diff-filter --min-parents --max-parents --decorate-refs --decorate-refs-exclude'],
        [FLAG, '-p --patch -u -s --no-patch --shortstat --numstat --name-only --name-status --oneline --graph --all --branches --tags --remotes --reverse --follow --no-merges --merges --first-parent --no-decorate --abbrev-commit --no-abbrev-commit -i --regexp-ignore-case -E --extended-regexp -F --fixed-strings --all-match --invert-grep --full-diff --raw --cc -m -c --summary --source -g --walk-reflogs --date-order --topo-order --author-date-order --left-right --cherry-pick --boundary --no-walk --pickaxe-all --pickaxe-regex -w -b --ignore-all-space --ignore-space-change --no-color --log-size --show-signature --mailmap --no-mailmap --full-history --simplify-merges --ancestry-path --parents --children --no-renames --compact-summary -0 -1 -2 -3 -4 -5 -6 -7 -8 -9'],
        [{ attached: true }, '--color --decorate --date --format --pretty --abbrev --word-diff --stat --dirstat --relative --notes --find-renames --find-copies -M -C'],
      ),
    },
    commit: {
      operands: 'path',
      stdin: 'data',
      workTree: 'forced',
      keeps: true,
      options: {
        ...GIT_MESSAGE,
        ...optionTable(
          [PATH_VALUE, '-t --template'],
          [DATA_VALUE, '-C -c --reuse-message --reedit-message --author --date --fixup --squash --cleanup --trailer'],
          [{ workTree: true }, '-a --all -p --patch --interactive'],
          // each of these only prints what a commit would hold (`--short` and the rest imply `--dry-run`)
          [{ workTree: false }, '--dry-run --short --porcelain --long'],
          [FLAG, '-q --quiet -v --verbose -s --signoff --no-signoff -n --no-verify --verify --amend -e --edit --no-edit --allow-empty --allow-empty-message -i --include -o --only -z --null --branch --status --no-status --reset-author --no-gpg-sign -S -u --no-post-rewrite'],
          [{ attached: true }, '--gpg-sign --untracked-files'],
        ),
      },
    },
    add: {
      operands: 'path',
      workTree: 'forced',
      options: optionTable(
        [{ workTree: true }, '-A --all -u --update --no-ignore-removal -p --patch -i --interactive -e --edit --renormalize'],
        [{ workTree: false }, '-n --dry-run'],
        [FLAG, '-f --force -v --verbose -N --intent-to-add --ignore-errors --ignore-missing --no-all --ignore-removal --refresh --sparse'],
      ),
    },
    status: {
      operands: 'path',
      options: optionTable(
        [FLAG, '-s --short -b --branch --show-stash --porcelain --long -v --verbose -u --ignored --no-renames --renames -z --no-ahead-behind --ahead-behind'],
        [{ attached: true }, '--untracked-files --ignore-submodules --column --no-column --find-renames'],
      ),
    },
    tag: {
      operands: 'path',
      stdin: 'data',
      keeps: true,
      options: {
        ...GIT_MESSAGE,
        ...optionTable(
          [DATA_VALUE, '-u --local-user --cleanup --sort --format --points-at --contains --no-contains --merged --no-merged'],
          [FLAG, '-a --annotate -s --sign --no-sign -f --force -d --delete -l --list -v --verify -e --edit -i --ignore-case --create-reflog --no-column -n'],
          [{ attached: true }, '--column'],
        ),
      },
    },
    merge: {
      operands: 'path',
      stdin: 'data',
      keeps: true,
      options: {
        ...GIT_MESSAGE,
        ...optionTable(
          [DATA_VALUE, '-s --strategy -X --strategy-option --cleanup --into-name'],
          [FLAG, '--commit --no-commit -e --edit --no-edit --ff --no-ff --ff-only --no-log --stat -n --no-stat --squash --no-squash --verify --no-verify -q --quiet -v --verbose --progress --no-progress --autostash --no-autostash --allow-unrelated-histories --rerere-autoupdate --no-rerere-autoupdate --abort --quit --continue --signoff --no-signoff -S --no-gpg-sign --overwrite-ignore --no-overwrite-ignore'],
          [{ attached: true }, '--gpg-sign --log'],
        ),
      },
    },
    stash: STASH_ROLES,
  },
};

const GH_BODY = optionTable([DATA_VALUE, '-b --body -R --repo'], [PATH_VALUE, '-F --body-file']);
const GH_CREATE = optionTable(
  [DATA_VALUE, '-t --title -a --assignee -l --label -m --milestone -p --project -T --template'],
  [PATH_VALUE, '--recover'],
  [FLAG, '-w --web -e --editor'],
);
const GH_EDIT = optionTable(
  [DATA_VALUE, '-t --title -m --milestone --add-label --remove-label --add-assignee --remove-assignee --add-project --remove-project'],
  [FLAG, '--remove-milestone'],
);
const GH_COMMENT = optionTable([FLAG, '-e --editor -w --web --edit-last --create-if-none --delete-last --yes']);
const ghRoles = (options: Readonly<Record<string, OptionRole>>): CommandRoles => ({ operands: 'path', stdin: 'data', keeps: true, options: { ...GH_BODY, ...options } });

const GH_ROLES: CommandRoles = {
  operands: 'path',
  options: {},
  subcommands: {
    issue: { operands: 'path', options: {}, subcommands: { create: ghRoles(GH_CREATE), comment: ghRoles(GH_COMMENT), edit: ghRoles(GH_EDIT) } },
    pr: {
      operands: 'path',
      options: {},
      subcommands: {
        create: ghRoles({ ...GH_CREATE, ...optionTable([DATA_VALUE, '-B --base -H --head -r --reviewer'], [FLAG, '-d --draft -f --fill --fill-first --fill-verbose --no-maintainer-edit --dry-run']) }),
        comment: ghRoles(GH_COMMENT),
        edit: ghRoles({ ...GH_EDIT, ...optionTable([DATA_VALUE, '-B --base --add-reviewer --remove-reviewer']) }),
        review: ghRoles(optionTable([FLAG, '-a --approve -c --comment -r --request-changes'])),
      },
    },
  },
};

const GLAB_NOTE: CommandRoles = { operands: 'path', keeps: true, options: optionTable([DATA_VALUE, '-m --message -R --repo'], [FLAG, '--unique']) };

const GLAB_ROLES: CommandRoles = {
  operands: 'path',
  options: {},
  subcommands: {
    mr: {
      operands: 'path',
      options: {},
      subcommands: {
        create: {
          operands: 'path',
          keeps: true,
          options: optionTable(
            [DATA_VALUE, '-t --title -d --description -s --source-branch -b --target-branch -a --assignee -l --label -m --milestone -R --repo --reviewer --related-issue --target-project'],
            [FLAG, '--draft --wip -f --fill --fill-commit-body -y --yes -w --web --remove-source-branch --squash-before-merge --allow-collaboration --create-source-branch --push --no-editor --copy-issue-labels --signoff'],
          ),
        },
        note: GLAB_NOTE,
      },
    },
    issue: {
      operands: 'path',
      options: {},
      subcommands: {
        create: {
          operands: 'path',
          keeps: true,
          options: optionTable(
            [DATA_VALUE, '-t --title -d --description -a --assignee -l --label -m --milestone -R --repo --weight --due-date --epic --linked-mr'],
            [FLAG, '-c --confidential -y --yes -w --web --no-editor'],
          ),
        },
        note: GLAB_NOTE,
      },
    },
  },
};

/**
 * The one table of argument roles the control-file scan reads (`control-file-gate.ts`). A command absent here, or given an
 * option its entry does not list, may open any of its words. Commands that open nothing hold only data.
 */
const ARGUMENT_ROLES: ReadonlyMap<string, CommandRoles> = new Map<string, CommandRoles>([
  ...['echo', 'printf', 'expr', 'test', '[', '[[', 'basename', 'dirname', 'true', 'false', ':'].map((name): [string, CommandRoles] => [name, name === 'printf' ? { operands: 'data', options: {}, optionsEndAtOperand: true } : DATA_ONLY]),
  ...['write-host', 'write-output'].map((name): [string, CommandRoles] => [name, { operands: 'data', dialect: 'powershell', cmdlet: true }]),
  ['tr', { operands: 'data', stdin: 'data' }],
  // bash's `type` names what a command name runs and opens nothing
  ['type', { operands: 'data', dialect: 'bash' }],
  // bash's `pwd` prints the folder it is in and opens nothing; PowerShell's is Get-Location
  ['pwd', { operands: 'data', dialect: 'bash', stdin: 'data', options: optionTable([FLAG, '-L -P']) }],
  ['tee', PATHS_FROM_STDIN],
  ...['cat', 'head', 'tail', 'wc', 'nl', 'tac'].map((name): [string, CommandRoles] => [name, { ...PATHS_FROM_STDIN, shallow: true }]),
  ...['ls', 'dir', 'vdir', 'stat', 'file', 'cp', 'mv', 'rm', 'rmdir', 'mkdir', 'touch', 'ln', 'diff', 'cmp', 'du', 'tree', 'readlink', 'realpath'].map((name): [string, CommandRoles] => [name, PATHS_ONLY]),
  ...POSIX_SHELLS.map((name): [string, CommandRoles] => [name, SHELL_ROLES]),
  ['fish', FISH_ROLES],
  ['eval', { operands: 'shell', dialect: 'bash' }],
  ['node', {
    operands: 'path',
    optionsEndAtOperand: true,
    stdin: 'code',
    options: optionTable(
      [{ value: 'code' }, '-e --eval -p --print -pe'],
      [PATH_VALUE, '-r --require --import --loader --experimental-loader --env-file'],
      [DATA_VALUE, '-C --conditions --input-type'],
      [FLAG, '-c --check -i --interactive --no-warnings --enable-source-maps --trace-warnings --test --watch --experimental-strip-types --no-experimental-strip-types -v --version -h --help'],
    ),
  }],
  ...['python', 'python3'].map((name): [string, CommandRoles] => [name, PYTHON_ROLES]),
  ['perl', PERL_ROLES],
  ['ruby', { ...PERL_ROLES, options: optionTable([{ value: 'code' }, '-e'], [PATH_VALUE, '-I'], [DATA_VALUE, '-r'], [FLAG, '-n -p -l -a -w -c -v']) }],
  ['php', {
    operands: 'path',
    optionsEndAtOperand: true,
    stdin: 'code',
    options: optionTable([{ value: 'code', ends: true }, '-r'], [{ value: 'code' }, '-B -R -E'], [{ value: 'path', ends: true }, '-f'], [PATH_VALUE, '-c'], [DATA_VALUE, '-d'], [FLAG, '-n -q -l -s -v -i -m -h -H -e -w']),
  }],
  ['get-content', {
    operands: 'path',
    dialect: 'powershell',
    cmdlet: true,
    parameters: true,
    shallow: true,
    options: optionTable(
      [PATH_VALUE, '-path -literalpath -lp -pspath'],
      [DATA_VALUE, '-readcount -totalcount -first -head -tail -last -delimiter -encoding -stream -include -exclude -filter -erroraction -ea -errorvariable -ev -outvariable -ov -outbuffer -ob -pipelinevariable -pv -warningaction -wa -warningvariable -wv -informationaction -infa -informationvariable -iv -progressaction -proga'],
      [FLAG, '-raw -wait -force -asbytestream -verbose -vb -debug -db'],
    ),
  }],
  ...['pwsh', 'powershell'].map((name): [string, CommandRoles] => [name, PWSH_ROLES]),
  ['grep', GREP_ROLES],
  ['rg', RG_ROLES],
  ['git', GIT_ROLES],
  ['gh', GH_ROLES],
  ['glab', GLAB_ROLES],
]);

// PowerShell's aliases of the cmdlets above, which PowerShell runs before any program of that name.
const PS_ROLE_ALIASES: ReadonlyMap<string, string> = new Map([
  ['echo', 'write-output'], ['write', 'write-output'], ['gc', 'get-content'], ['type', 'get-content'],
  // pwsh on Linux and macOS runs the system's `cat` instead
  ...(process.platform === 'win32' ? [['cat', 'get-content'] as const] : []),
]);

// How deep the parser follows nested shell text, and the role table a wrapper's wrapped command.
const MAX_SHELL_DEPTH = 8;

type OptionArgument = 'none' | 'required' | 'optional';

export interface WrapperOption {
  readonly short?: string;
  readonly long?: string;
  readonly argument: OptionArgument;
  /** What the option does, when it matters to a check; `file`: its value is a file the wrapper opens. */
  readonly role?: 'chdir' | 'split' | 'replace' | 'chroot' | 'login' | 'noCommand' | 'script' | 'exec' | 'file';
}

const option = (short: string | undefined, long?: string, argument: OptionArgument = 'none', role?: WrapperOption['role']): WrapperOption => ({
  ...(short !== undefined ? { short } : {}),
  ...(long !== undefined ? { long } : {}),
  argument,
  ...(role !== undefined ? { role } : {}),
});
const HELP = [option(undefined, 'help'), option(undefined, 'version')];

/** The replace string the last replace option given sets, `{}` for one that takes none; undefined without one. */
export function replaceString(given: ReadonlyArray<{ readonly option: WrapperOption; readonly value: string | undefined }>): string | undefined {
  const replacing = given.filter((g) => g.option.role === 'replace').at(-1);
  return replacing === undefined ? undefined : replacing.value ?? '{}';
}

/** The input delimiter the last `-d` or `-0` given sets, `-0`'s as `\0`; null for a computed one, undefined for neither. */
function inputDelimiter(given: ReadonlyArray<{ readonly option: WrapperOption; readonly value: string | undefined }>): string | null | undefined {
  const last = given.filter((g) => g.option.short === 'd' || g.option.short === '0').at(-1);
  if (last === undefined) return undefined;
  return last.option.short === '0' ? '\\0' : last.value ?? null;
}
// util-linux su; runuser adds -u. `-` alone is -l.
const SU_OPTIONS = [
  option('m', 'preserve-environment'), option('p'), option('w', 'whitelist-environment', 'required'), option('g', 'group', 'required'),
  option('G', 'supp-group', 'required'), option('l', 'login', 'none', 'login'), option('c', 'command', 'required', 'script'),
  option(undefined, 'session-command', 'required', 'script'), option('f', 'fast'), option('s', 'shell', 'required', 'file'), option('P', 'pty'),
  option('h', 'help'), option('V', 'version'),
];

/**
 * The wrappers, beside `ARGUMENT_ROLES`: every option each accepts (GNU coreutils and findutils, sudo 1.9, bash builtins), which
 * both the role table (`unwrap`) and worktree isolation read; any other option makes the wrapper's words unknown to both.
 */
export const WRAPPERS: ReadonlyMap<string, readonly WrapperOption[]> = new Map([
  ['env', [
    option('i', 'ignore-environment'), option('0', 'null'), option('u', 'unset', 'required'), option('C', 'chdir', 'required', 'chdir'),
    option('S', 'split-string', 'required', 'split'), option('a', 'argv0', 'required'), option('v', 'debug'),
    option(undefined, 'block-signal', 'optional'), option(undefined, 'default-signal', 'optional'), option(undefined, 'ignore-signal', 'optional'),
    option(undefined, 'list-signal-handling'), ...HELP,
  ]],
  ['command', [option('p'), option('v'), option('V')]],
  ['builtin', []],
  ['exec', [option('a', undefined, 'required'), option('c'), option('l')]],
  ['nohup', HELP],
  ['nice', [option('n', 'adjustment', 'required'), ...HELP]],
  ['time', [option('f', 'format', 'required'), option('o', 'output', 'required', 'file'), option('a', 'append'), option('p', 'portability'), option('v', 'verbose'), option('q', 'quiet'), option('V', 'version'), option(undefined, 'help')]],
  ['timeout', [option('s', 'signal', 'required'), option('k', 'kill-after', 'required'), option('v', 'verbose'), option(undefined, 'preserve-status'), option(undefined, 'foreground'), ...HELP]],
  ['sudo', [
    option('A', 'askpass'), option('b', 'background'), option('B', 'bell'), option('C', 'close-from', 'required'), option('D', 'chdir', 'required', 'chdir'),
    option('E'), option(undefined, 'preserve-env', 'optional'), option('e', 'edit', 'none', 'noCommand'), option('g', 'group', 'required'), option('H', 'set-home'),
    option('h', undefined, 'optional'), option(undefined, 'host', 'required'), option(undefined, 'help'), option('i', 'login', 'none', 'login'),
    option('K', 'remove-timestamp'), option('k', 'reset-timestamp'), option('l', 'list'), option('N', 'no-update'), option('n', 'non-interactive'),
    option('P', 'preserve-groups'), option('p', 'prompt', 'required'), option('R', 'chroot', 'required', 'chroot'), option('r', 'role', 'required'),
    option('S', 'stdin'), option('s', 'shell'), option('T', 'command-timeout', 'required'), option('t', 'type', 'required'),
    option('U', 'other-user', 'required'), option('u', 'user', 'required'), option('V', 'version'), option('v', 'validate'),
  ]],
  ['stdbuf', [option('i', 'input', 'required'), option('o', 'output', 'required'), option('e', 'error', 'required'), ...HELP]],
  ['xargs', [
    option('0', 'null'), option('a', 'arg-file', 'required', 'file'), option('d', 'delimiter', 'required'), option('E', undefined, 'required'),
    option('e', 'eof', 'optional'), option('I', undefined, 'required', 'replace'), option('i', 'replace', 'optional', 'replace'),
    option('L', undefined, 'required'), option('l', 'max-lines', 'optional'), option('n', 'max-args', 'required'), option('o', 'open-tty'),
    option('P', 'max-procs', 'required'), option('p', 'interactive'), option('r', 'no-run-if-empty'), option('s', 'max-chars', 'required'),
    option('t', 'verbose'), option('x', 'exit'), option(undefined, 'process-slot-var', 'required'), option(undefined, 'show-limits'), ...HELP,
  ]],
  ['setsid', [option('c', 'ctty'), option('f', 'fork'), option('w', 'wait'), option('h', 'help'), option('V', 'version')]],
  ['doas', [option('C', undefined, 'required', 'noCommand'), option('L'), option('n'), option('s'), option('u', undefined, 'required')]],
  ['flock', [
    option('s', 'shared'), option('x', 'exclusive'), option('e'), option('u', 'unlock'), option('n', 'nonblock'), option(undefined, 'nb'),
    option('w', 'timeout', 'required'), option(undefined, 'wait', 'required'), option('E', 'conflict-exit-code', 'required'), option('o', 'close'),
    option('F', 'no-fork'), option('c', 'command', 'required', 'script'), option(undefined, 'verbose'), option('h', 'help'), option('V', 'version'),
  ]],
  ['watch', [
    option('n', 'interval', 'required'), option('d', 'differences', 'optional'), option('e', 'errexit'), option('g', 'chgexit'), option('q', 'equexit', 'required'),
    option('c', 'color'), option('C', 'no-color'), option('t', 'no-title'), option('b', 'beep'), option('p', 'precise'), option('x', 'exec', 'none', 'exec'),
    option('w', 'no-wrap'), option('r', 'no-rerun'), option('h', 'help'), option('v', 'version'),
  ]],
  // GNU parallel's common options; the rest of its table (remote logins among it) blocks.
  ['parallel', [
    option('j', 'jobs', 'required'), option('k', 'keep-order'), option('n', 'max-args', 'required'), option('N', undefined, 'required'), option('X'), option('m'),
    option('q', 'quote'), option('0', 'null'), option('a', 'arg-file', 'required', 'file'), option('d', 'delimiter', 'required'), option('I', undefined, 'required', 'replace'),
    option('i', 'replace', 'optional', 'replace'), option('r', 'no-run-if-empty'), option('t', 'verbose'), option('v'), option('u', 'ungroup'), option('g', 'group'),
    option(undefined, 'line-buffer'), option(undefined, 'tag'), option(undefined, 'dry-run'), option(undefined, 'bar'), option(undefined, 'progress'), option(undefined, 'eta'),
    option(undefined, 'halt', 'required'), option(undefined, 'joblog', 'required', 'file'), option(undefined, 'results', 'required', 'file'), option(undefined, 'timeout', 'required'),
    option(undefined, 'retries', 'required'), option(undefined, 'colsep', 'required'), option(undefined, 'header', 'required'), option(undefined, 'workdir', 'required', 'chdir'),
    option(undefined, 'wd', 'required', 'chdir'), option(undefined, 'will-cite'), ...HELP,
  ]],
  // util-linux 2.39.
  ['ionice', [
    option('c', 'class', 'required'), option('n', 'classdata', 'required'), option('p', 'pid', 'required', 'noCommand'), option('P', 'pgid', 'required', 'noCommand'),
    option('u', 'uid', 'required', 'noCommand'), option('t', 'ignore'), option('h', 'help'), option('V', 'version'),
  ]],
  ['taskset', [option('a', 'all-tasks'), option('p', 'pid', 'none', 'noCommand'), option('c', 'cpu-list'), option('h', 'help'), option('V', 'version')]],
  ['chrt', [
    option('b', 'batch'), option('d', 'deadline'), option('f', 'fifo'), option('i', 'idle'), option('o', 'other'), option('r', 'rr'), option('R', 'reset-on-fork'),
    option('T', 'sched-runtime', 'required'), option('P', 'sched-period', 'required'), option('D', 'sched-deadline', 'required'), option('a', 'all-tasks'),
    option('m', 'max', 'none', 'noCommand'), option('p', 'pid', 'none', 'noCommand'), option('v', 'verbose'), option('h', 'help'), option('V', 'version'),
  ]],
  // BSD script's -t takes a value where util-linux's takes an attached file, so neither form is read.
  ['script', [
    option('I', 'log-in', 'required', 'file'), option('O', 'log-out', 'required', 'file'), option('B', 'log-io', 'required', 'file'), option('T', 'log-timing', 'required', 'file'),
    option('m', 'logging-format', 'required'), option('a', 'append'), option('c', 'command', 'required', 'script'), option('e', 'return'), option('f', 'flush'),
    option(undefined, 'force'), option('E', 'echo', 'required'), option('o', 'output-limit', 'required'), option('q', 'quiet'), option('h', 'help'), option('V', 'version'),
  ]],
  ['su', SU_OPTIONS],
  ['runuser', [option('u', 'user', 'required'), ...SU_OPTIONS]],
  ['winpty', [option('h', 'help'), option(undefined, 'mouse'), option(undefined, 'showkey'), option(undefined, 'version')]],
  ['cross-env', []],
  ['cross-env-shell', []],
  // npm 7+ exec; npm configuration given as an option blocks.
  ['npx', [
    option('p', 'package', 'required'), option('c', 'call', 'required', 'script'), option('y', 'yes'), option(undefined, 'no'), option(undefined, 'no-install'),
    option(undefined, 'ignore-existing'), option('q', 'quiet'), option(undefined, 'silent'), option('w', 'workspace', 'required'), option(undefined, 'workspaces'),
    option(undefined, 'include-workspace-root'), option(undefined, 'prefer-offline'), option(undefined, 'prefer-online'), option(undefined, 'offline'),
    option(undefined, 'loglevel', 'required'), ...HELP,
  ]],
]);
// These take `NAME=value` operands before the command.
export const ENV_SETTERS: ReadonlySet<string> = new Set(['env', 'sudo', 'cross-env', 'cross-env-shell']);

/** Whether a wrapper's first operand is a value of its own before the command: timeout's duration, taskset's CPU mask, chrt's priority when given. */
export function wrapperValueOperand(name: string, word: string | undefined): boolean {
  return name === 'timeout' || name === 'taskset' || (name === 'chrt' && /^\d+$/.test(word ?? ''));
}

/** Whether `word`, where a wrapper's option may stand, is nice's `-N` adjustment, which its option table does not spell. */
export function wrapperAdjustment(name: string, word: string): boolean {
  return name === 'nice' && /^-\d+$/.test(word);
}

// The wrappers whose words after their own are a command the role table reads as if written alone; the last three are bash's own.
const RUNS_COMMAND: ReadonlySet<string> = new Set(['env', 'nice', 'nohup', 'timeout', 'stdbuf', 'time', 'sudo', 'doas', 'setsid', 'ionice', 'taskset', 'chrt', 'xargs', 'winpty', 'cross-env', 'command', 'builtin', 'exec']);
const BASH_WRAPPERS: ReadonlySet<string> = new Set(['command', 'builtin', 'exec']);

/** A wrapper's own words, read by `WRAPPERS`. */
interface Unwrapped {
  /** The index of the command it runs; the words' length when it runs none of them. */
  readonly at: number;
  /** The roles of the words before `at`, and the values attached to its option words (`ArgumentRoles.values`). */
  readonly roles: readonly ArgumentRole[];
  readonly values: ReadonlyMap<number, string>;
  /** The folders it runs the command in (`env -C`), each undefined where computed. */
  readonly folders: ReadonlyArray<string | undefined>;
  /** The user it runs the command as (`sudo -u`, `su`), and the home that command sees. */
  readonly user?: UserSwitch;
  /** It gives the command words the text does not show (`xargs`). */
  readonly appends: boolean;
  /** It gives the command a standard input other than its own: xargs' /dev/null or a terminal, winpty's console. */
  readonly ownStdin: boolean;
  /** xargs' replace string: a word holding it is one the text does not show. */
  readonly replace: string | undefined;
  /** xargs reads its input from a file (`-a`), never its standard input. */
  readonly argFile?: boolean;
  /** xargs' input delimiter as written (`-d`, `-0` as `\0`); null where computed. */
  readonly delimiter?: string | null;
  /** The shell text it runs (`ShellText`), joined with spaces: each part a word's index, or the text an option word holds attached. */
  readonly text?: ReadonlyArray<number | string>;
  /** The files it writes in the folder it runs in that no word names (`script`'s `typescript`). */
  readonly writes?: readonly string[];
  /** Its text is env -S's, which splits words itself, `\_` among its separators, and runs them with no shell; a shell's reading of it reads every word env runs. */
  readonly splits?: boolean;
}

/**
 * The user a wrapper runs its command as (docs/permissions.md "Control files"); `name` undefined where computed. `home` 'either':
 * sudo's policy decides HOME. `expands`: sudo -s or -i hands the words to a shell, which expands only their `$NAME`.
 */
export interface UserSwitch {
  readonly name: string | undefined;
  readonly home: 'target' | 'own' | 'either';
  readonly login: boolean;
  readonly expands: boolean;
}

/** One option a wrapper was given (`getopt`): its value, undefined where computed or absent, and the word that holds it. */
interface GivenOption {
  readonly option: WrapperOption;
  readonly value: string | undefined;
  readonly at: number;
  readonly attached: boolean;
}

/** GNU getopt_long over a wrapper's words, permuting unless `stop` ends the options at the first operand (`end`); 'unknown' for an option it does not list or a computed word. */
function getopt(words: ReadonlyArray<string | undefined>, options: readonly WrapperOption[], stop: boolean): { given: GivenOption[]; operands: number[]; end: number } | 'unknown' {
  const given: GivenOption[] = [];
  const operands: number[] = [];
  for (let k = 1; k < words.length; k++) {
    const word = words[k];
    if (word === undefined) return 'unknown';
    if (word === '--' || (stop && (!word.startsWith('-') || word === '-'))) {
      const from = word === '--' ? k + 1 : k;
      for (let j = from; j < words.length; j++) operands.push(j);
      return { given, operands, end: from };
    }
    if (!word.startsWith('-') || word === '-') {
      operands.push(k);
      continue;
    }
    if (word.startsWith('--')) {
      const eq = word.indexOf('=');
      const spelled = word.slice(2, eq < 0 ? undefined : eq);
      const exact = options.find((o) => o.long === spelled);
      const matches = exact ? [exact] : options.filter((o) => o.long?.startsWith(spelled));
      const long = matches.length === 1 ? matches[0]! : undefined;
      if (long === undefined || (eq >= 0 && long.argument === 'none')) return 'unknown';
      if (eq < 0 && long.argument === 'required') {
        if (k + 1 >= words.length) return 'unknown';
        given.push({ option: long, value: words[k + 1], at: ++k, attached: false });
      } else {
        given.push({ option: long, value: eq < 0 ? undefined : word.slice(eq + 1), at: k, attached: true });
      }
      continue;
    }
    for (let at = 1; at < word.length; at++) {
      const short = options.find((o) => o.short === word[at]);
      if (short === undefined) return 'unknown';
      if (short.argument === 'none') {
        given.push({ option: short, value: undefined, at: k, attached: true });
        continue;
      }
      const attached = word.slice(at + 1);
      if (attached !== '' || short.argument === 'optional') {
        given.push({ option: short, value: attached === '' ? undefined : attached, at: k, attached: true });
      } else {
        if (k + 1 >= words.length) return 'unknown';
        given.push({ option: short, value: words[k + 1], at: ++k, attached: false });
      }
      break;
    }
  }
  return { given, operands, end: words.length };
}

/** The role of the value of a wrapper's option: shell text, a file it opens, the folder it runs in, or data. */
function valueRole(option: WrapperOption): ArgumentRole {
  return option.role === 'script' ? 'shell' : option.role === 'file' ? 'path' : option.role === 'chdir' ? 'folder' : 'data';
}

/** The roles and attached values of the option words `getopt` read, every other word before `end` data. */
function optionRoles(given: readonly GivenOption[], end: number): { roles: ArgumentRole[]; values: Map<number, string> } {
  const roles: ArgumentRole[] = ['path'];
  for (let k = 1; k < end; k++) roles[k] = 'data';
  const values = new Map<number, string>();
  for (const { option, value, at, attached } of given) {
    if (option.argument === 'none' || value === undefined && attached) continue;
    roles[at] = valueRole(option);
    if (attached && value !== undefined) values.set(at, value);
  }
  return { roles, values };
}

/** The shell text option among `given` (`su -c`, `script -c`), as `Unwrapped.text`; 'unknown' where computed. */
function scriptText(given: readonly GivenOption[]): Array<number | string> | 'unknown' | undefined {
  const script = given.filter((g) => g.option.role === 'script').at(-1);
  if (script === undefined) return undefined;
  if (script.value === undefined) return 'unknown';
  return [script.attached ? script.value : script.at];
}

// The wrappers whose words do not simply end at the command they run, which `unwrapOwn` reads.
const OWN_SYNTAX: ReadonlySet<string> = new Set(['su', 'runuser', 'flock', 'script', 'watch']);

/** su, runuser, flock, script and watch, whose words do not end at a command; what each runs: docs/permissions.md "Control files". */
function unwrapOwn(key: string, words: ReadonlyArray<string | undefined>, options: readonly WrapperOption[]): Unwrapped | 'unknown' {
  const plain = { folders: [], appends: false, ownStdin: false, replace: undefined };
  if (key === 'watch' || key === 'flock' || key === 'runuser') {
    const head = getopt(words, options, true);
    if (head === 'unknown') return 'unknown';
    const { roles, values } = optionRoles(head.given, head.end);
    const { end } = head;
    if (key === 'watch') {
      if (head.given.some((g) => g.option.role === 'exec') || end >= words.length) return { ...plain, at: end, roles, values };
      for (let k = end; k < words.length; k++) roles[k] = 'shell';
      return { ...plain, at: words.length, roles, values, text: words.slice(end).map((_, k) => end + k) };
    }
    if (key === 'flock') {
      const text = scriptText(head.given);
      if (text === 'unknown' || end >= words.length) return 'unknown';
      // the lock file, which flock creates where it is missing, or a descriptor's number
      roles[end] = /^\d+$/.test(words[end]!) ? 'data' : 'path';
      const flag = words[end + 1];
      if (text !== undefined) return { ...plain, at: words.length, roles, values, text };
      if (flag === '-c' || flag === '--command') {
        if (end + 2 >= words.length || words[end + 2] === undefined) return 'unknown';
        roles[end + 1] = 'data';
        roles[end + 2] = 'shell';
        for (let k = end + 3; k < words.length; k++) roles[k] = 'data';
        return { ...plain, at: words.length, roles, values, text: [end + 2] };
      }
      return { ...plain, at: end + 1, roles, values };
    }
    const direct = head.given.filter((g) => g.option.short === 'u').at(-1);
    if (direct !== undefined) return { ...plain, at: end, roles, values, user: { name: direct.value, home: 'target', login: false, expands: false } };
  }
  const parsed = getopt(words, options, false);
  if (parsed === 'unknown') return 'unknown';
  const { roles, values } = optionRoles(parsed.given, words.length);
  let text = scriptText(parsed.given);
  if (text === 'unknown') return 'unknown';
  if (key === 'script') {
    if (parsed.operands.length > 1) return 'unknown';
    for (const k of parsed.operands) roles[k] = 'path';
    const logged = parsed.operands.length > 0 || parsed.given.some((g) => g.option.short === 'O' || g.option.short === 'B');
    return { ...plain, at: words.length, roles, values, ...(text === undefined ? {} : { text }), writes: logged ? [] : ['typescript'] };
  }
  let operands = parsed.operands;
  const dash = operands[0] !== undefined && words[operands[0]] === '-';
  if (dash) operands = operands.slice(1);
  const [userAt, ...shellArgs] = operands;
  // the words after the user go to the user's shell: with `-c TEXT` among them it runs TEXT, the rest being its `$0`...
  if (text === undefined && shellArgs.length > 0) {
    if (words[shellArgs[0]!] !== '-c' || shellArgs.length < 2) return 'unknown';
    text = [shellArgs[1]!];
    roles[shellArgs[1]!] = 'shell';
  }
  const login = dash || parsed.given.some((g) => g.option.role === 'login');
  const preserves = parsed.given.some((g) => g.option.short === 'm' || g.option.short === 'p');
  const user: UserSwitch = { name: userAt === undefined ? 'root' : words[userAt], home: login || !preserves ? 'target' : 'own', login, expands: false };
  return { ...plain, at: words.length, roles, values, user, ...(text === undefined ? {} : { text }) };
}

/** A wrapper's words (`WRAPPERS`); undefined for no wrapper, 'unknown' for a wrapper, option or word the role table cannot follow. */
function unwrap(words: ReadonlyArray<string | undefined>, dialect: ShellKind): Unwrapped | 'unknown' | undefined {
  const name = words[0];
  if (name === undefined) return undefined;
  const key = dialect === 'powershell' ? name.toLowerCase() : name;
  const options = WRAPPERS.get(key);
  if (options === undefined) return undefined;
  if (dialect === 'bash' && OWN_SYNTAX.has(key)) return unwrapOwn(key, words, options);
  if (!RUNS_COMMAND.has(key) || (dialect === 'powershell' && BASH_WRAPPERS.has(key))) return 'unknown';
  const roles: ArgumentRole[] = ['path'];
  const values = new Map<number, string>();
  const folders: Array<string | undefined> = [];
  const given: Array<{ readonly option: WrapperOption; readonly value: string | undefined }> = [];
  let home = false;
  let split: number | string | undefined;
  /** Records `option` given at word `k` with `value`, attached to that word or the word itself; false where the table cannot follow it. */
  const take = (option: WrapperOption, value: string | undefined, k: number, attached: boolean): boolean => {
    const { role } = option;
    if (role === 'chroot' || role === 'noCommand' || role === 'script' || role === 'exec') return false;
    // a computed split text or replace string may stand for any command
    if (!attached && value === undefined && (role === 'split' || role === 'replace')) return false;
    given.push({ option, value });
    if (role === 'login') home = true;
    if (role === 'chdir') folders.push(value);
    if (role === 'split') split = attached ? value : k;
    if (option.argument === 'none' || (attached && value === undefined)) return true;
    roles[k] = role === 'chdir' ? 'folder' : role === 'split' ? 'shell' : role === 'file' ? 'path' : 'data';
    if (attached && value !== undefined) values.set(k, value);
    return true;
  };
  let assigned = false;
  let k = 1;
  for (; k < words.length; k++) {
    const word = words[k];
    if (word === undefined) return 'unknown';
    const assignment = ENV_SETTERS.has(key) ? /^[A-Za-z_][A-Za-z0-9_]*=/.exec(word) : null;
    if (assignment !== null) {
      roles[k] = 'path';
      values.set(k, word.slice(assignment[0].length));
      assigned = true;
      continue;
    }
    // options end at the first operand, and for env and sudo at the first assignment; env's `-` is its -i
    if (assigned || !word.startsWith('-') || word === '-') {
      if (key !== 'env' || word !== '-' || assigned) break;
      roles[k] = 'data';
      continue;
    }
    roles[k] = 'data';
    if (word === '--') {
      k++;
      break;
    }
    if (wrapperAdjustment(key, word)) continue;
    if (word.startsWith('--')) {
      const eq = word.indexOf('=');
      const spelled = word.slice(2, eq < 0 ? undefined : eq);
      // getopt_long takes any unambiguous prefix of a long option
      const exact = options.find((o) => o.long === spelled);
      const matches = exact ? [exact] : options.filter((o) => o.long?.startsWith(spelled));
      const long = matches.length === 1 ? matches[0]! : undefined;
      if (long === undefined || (eq >= 0 && long.argument === 'none')) return 'unknown';
      if (eq < 0 && long.argument === 'required') {
        if (k + 1 >= words.length || !take(long, words[k + 1], k + 1, false)) return 'unknown';
        k++;
      } else if (!take(long, eq < 0 ? undefined : word.slice(eq + 1), k, true)) {
        return 'unknown';
      }
      continue;
    }
    // a cluster of letters; the first that takes a value takes the rest of the word, or the next word
    for (let at = 1; at < word.length; at++) {
      const short = options.find((o) => o.short === word[at]);
      if (short === undefined) return 'unknown';
      if (short.argument === 'none') {
        if (!take(short, undefined, k, true)) return 'unknown';
        continue;
      }
      const attached = word.slice(at + 1);
      if (attached !== '' || short.argument === 'optional') {
        if (!take(short, attached === '' ? undefined : attached, k, true)) return 'unknown';
      } else {
        if (k + 1 >= words.length || !take(short, words[k + 1], k + 1, false)) return 'unknown';
        k++;
      }
      break;
    }
  }
  if (split !== undefined) {
    // env -S splits its text into the command, and hands it each later word whole
    const text = [split, ...words.slice(k).map((_, n) => k + n)];
    for (; k < words.length; k++) roles[k] = 'shell';
    return { at: words.length, roles, values, folders, appends: false, ownStdin: false, replace: undefined, text, splits: true };
  }
  if (k < words.length && wrapperValueOperand(key, words[k])) roles[k++] = 'data';
  const xargs = key === 'xargs';
  const argFile = xargs && given.some((g) => g.option.role === 'file');
  const delimiter = xargs ? inputDelimiter(given) : undefined;
  const unwrapped = { at: k, roles, values, folders, appends: xargs, ownStdin: xargs || key === 'winpty', replace: xargs ? replaceString(given) : undefined, ...(argFile ? { argFile } : {}), ...(delimiter === undefined ? {} : { delimiter }) };
  if (key !== 'sudo' && key !== 'doas') return unwrapped;
  const target = given.filter((g) => g.option.short === 'u').at(-1);
  const named = target === undefined ? 'root' : target.value;
  // sudo -H and -i set HOME to the user's; otherwise the policy decides; sudo -s and -i hand the words to a shell
  const setsHome = home || given.some((g) => g.option.short === 'H');
  const shell = home || given.some((g) => g.option.short === 's');
  return { ...unwrapped, user: { name: named, home: setsHome ? 'target' : 'either', login: home, expands: key === 'sudo' && shell } };
}

/** What the wrappers around a command give it (`wrapping`). */
export interface Wrapping {
  /** The index of each command name in the words. */
  readonly names: readonly number[];
  /** The folders the command runs in (`env -C`, `sudo -D`), each undefined where computed. */
  readonly folders: ReadonlyArray<string | undefined>;
  /** The innermost user switch, which the words from `userAt` on run under, and each one that logs in (`sudo -i`, `su -`). */
  readonly user: UserSwitch | undefined;
  readonly userAt: number;
  readonly logins: readonly UserSwitch[];
  /** The files the wrappers write in the folder they run in (`Unwrapped.writes`). */
  readonly writes: readonly string[];
  /** A wrapper copies its command's output to a file (`copiesOutput`). */
  readonly captures: boolean;
}

// GNU parallel's options that copy each job's output, or a log of it, to files.
const PARALLEL_COPIES = ['results', 'files', 'output-as-files', 'joblog'];

/**
 * Whether a wrapper copies the output of the command it runs to a file: util-linux script's log, unless each log it is given
 * is /dev/null, and GNU parallel's `--results`, `--files` and `--joblog` among its own options, any abbreviation or computed
 * word of which may be one. nohup's `nohup.out` is none, since nohup writes it only where its output is a terminal and the
 * Bash tool's output is a pipe.
 */
function copiesOutput(words: ReadonlyArray<string | undefined>, dialect: ShellKind): boolean {
  const program = words[0];
  if (program === undefined) return false;
  const name = programName(program, dialect);
  if (name === 'script') {
    // a project's own `./script` is not util-linux script
    if (/[\\/]/.test(program) && !/^(?:[\\/]|[A-Za-z]:[\\/])/.test(program)) return false;
    const parsed = getopt(words, WRAPPERS.get('script')!, false);
    if (parsed === 'unknown') return true;
    const logs = [...parsed.operands.map((k) => words[k]), ...parsed.given.filter((g) => ['I', 'O', 'B'].includes(g.option.short ?? '')).map((g) => g.value)];
    return logs.length === 0 || logs.some((log) => log !== '/dev/null');
  }
  if (name !== 'parallel') return false;
  const options = WRAPPERS.get('parallel')!;
  for (let k = 1; k < words.length; k++) {
    const word = words[k];
    if (word === undefined) return true;
    if (word === '--' || word === '-' || !word.startsWith('-')) return false;
    const long = /^--([\w-]+)/.exec(word)?.[1];
    if (long !== undefined && PARALLEL_COPIES.some((option) => option.startsWith(long))) return true;
    // an option the table does not list leaves the next word read as an option too
    const head = getopt([program, word, ''], options, true);
    if (head !== 'unknown' && head.given.some((g) => !g.attached)) k++;
  }
  return false;
}

/** The command a wrapper runs, and what the wrappers around it give it (`WRAPPERS`). */
export function wrapping(words: ReadonlyArray<string | undefined>, dialect: ShellKind): Wrapping {
  const names = [0];
  const folders: Array<string | undefined> = [];
  const logins: UserSwitch[] = [];
  const writes: string[] = [];
  let user: UserSwitch | undefined;
  let userAt = 0;
  let captures = false;
  for (let at = 0, depth = 0; depth <= MAX_SHELL_DEPTH; depth++) {
    captures ||= copiesOutput(words.slice(at), dialect);
    const wrapped = unwrap(words.slice(at), dialect);
    if (wrapped === undefined || wrapped === 'unknown') break;
    folders.push(...wrapped.folders);
    writes.push(...(wrapped.writes ?? []));
    if (wrapped.user !== undefined) {
      user = wrapped.user;
      userAt = at + wrapped.at;
      if (wrapped.user.login) logins.push(wrapped.user);
    }
    if (at + wrapped.at >= words.length) break;
    at += wrapped.at;
    names.push(at);
  }
  return { names, folders, user, userAt, logins, writes, captures };
}

/**
 * Shell text a command runs, and the user whose shell runs it; `unknownFolder`: it runs in a folder no word names (`find -execdir`).
 * `dialect`: PowerShell's or cmd's text, bash's when absent; `encoded`: the text is an `-EncodedCommand` value; `folders`: the
 * folders the host starts the text in (`-WorkingDirectory`, git-bash's `--cd`, mintty's `--dir`); `args`: cmd's words after its
 * name, from which the caller's shell builds the command line cmd reads; `undecided`: a computed word or an option the check
 * does not know may change what the host runs.
 */
export interface ShellText extends PositionalWords {
  readonly text: string;
  readonly user: UserSwitch | undefined;
  readonly unknownFolder: boolean;
  readonly dialect?: 'powershell' | 'cmd';
  readonly encoded?: true;
  readonly folders?: ReadonlyArray<string | undefined>;
  readonly args?: ReadonlyArray<string | undefined>;
  readonly undecided?: true;
  /** Bash text csh or tcsh (`csh`) or fish runs, whose own assignments and variable forms bash does not read. */
  readonly flavor?: ShellFlavor;
}

/** The positional parameters a POSIX shell gives the text it runs (`-c`, or its input with `-s`). */
export interface PositionalWords {
  /** Its `$0`, `$1`, ...: the words after a `-c` text; with `appended`, xargs adds its input's words after them. */
  readonly positional?: ReadonlyArray<string | undefined>;
  readonly appended?: XargsInput;
  /** A word among `positional` holding this replace string gets each item xargs or find puts in it. */
  readonly replacing?: ReplaceInput;
  /** The shell's name as written, its `$0` where no word follows the text; absent where computed. */
  readonly shellName?: string;
}

export type ShellFlavor = 'csh' | 'fish';

/** Where xargs reads the items it puts in its command: a file (`-a`), else its standard input, split at `delimiter` (`Unwrapped.delimiter`). */
export interface XargsInput {
  readonly fromFile: boolean;
  readonly delimiter?: string | null;
}

/** A replace string and the input whose items it stands for; find's `{}` is one whose items are unknown (`fromFile`). */
export interface ReplaceInput extends XargsInput {
  readonly replace: string;
}

/** A word of the command xargs or find runs that holds its replace string but is no code (`cat ~/x/{}`): each input item put in it. */
export interface ReplacedWord extends ReplaceInput {
  /** The word's index in the words `innerCommands` was given. */
  readonly k: number;
}

// GNU find puts each path it reaches for `{}` anywhere in an `-exec` word.
const FIND_REPLACE: ReplaceInput = { replace: '{}', fromFile: true };

/**
 * Code xargs makes of its input: the whole input where it stands where the command takes code (`xargs sh -c`, `sh -c '$1'`),
 * or each input line put for `replace` in `template`, a code word holding it (`xargs -I{} sh -c {}`). Shell text of `dialect`
 * as `ShellText`'s, or with `code` an interpreter's (`python -c`); `fromFile`: xargs reads a file (`-a`), never its standard input.
 * `delimiter`: `Unwrapped.delimiter`. `parallel`: GNU parallel's job, whose items `parallelCommands` puts in.
 */
export interface InputCode extends CodeKind {
  readonly template?: string;
  readonly replace?: string;
  readonly fromFile: boolean;
  readonly user: UserSwitch | undefined;
  readonly unknownFolder: boolean;
  readonly delimiter?: string | null;
  readonly parallel?: ParallelJob;
}

/**
 * The bash text GNU parallel runs for each job: `template`, its command's words joined (each quoted with `-q`), each
 * replacement string as a PARALLEL_SLOT mark, undefined where each input item is itself the command line; `multiple`: a job
 * may take several items (`-n`, `-N`, `-X`, `-m`, `-L`).
 */
export interface ParallelJob {
  readonly template: string | undefined;
  readonly multiple: boolean;
}

/** A command another runs directly, with words the text shows: one `find -exec` runs, in each matched file's folder for `-execdir`. */
export interface InnerCommand {
  readonly words: ReadonlyArray<string | undefined>;
  readonly unknownFolder: boolean;
}

const SHELLS: ReadonlySet<string> = new Set([...POSIX_SHELLS, 'fish']);
const FIND_EXEC = /^-(?:exec|execdir|ok|okdir)$/;

// cmd's switch that runs the rest of its command line (`/c`, `/k`, `/r`, glued text included); Git Bash passes `//c` as `/c`.
const CMD_RUNS = /^\/{1,2}[ckr]([\s\S]*)$/i;

/** A command's file name as `shellHost` matches it: on Windows and under PowerShell without case or `.exe`. */
function programName(name: string, dialect: ShellKind): string {
  const file = name.split(dialect === 'bash' && process.platform !== 'win32' ? '/' : /[\\/]/).at(-1)!;
  return process.platform === 'win32' || dialect === 'powershell' ? file.toLowerCase().replace(/\.exe$/, '') : file;
}

/** The shell a command name starts, by its file name; on Windows, under PowerShell and for pwsh and cmd, without case or `.exe`. */
function shellHost(name: string, dialect: ShellKind): { readonly dialect: ShellKind | 'cmd'; readonly name: string } | undefined {
  const base = name.split(dialect === 'bash' && process.platform !== 'win32' ? '/' : /[\\/]/).at(-1)!.toLowerCase().replace(/\.exe$/, '');
  if (base === 'pwsh' || base === 'powershell') return { dialect: 'powershell', name: base };
  if (base === 'cmd') return { dialect: 'cmd', name: base };
  const shell = programName(name, dialect);
  return SHELLS.has(shell) ? { dialect: 'bash', name: shell } : undefined;
}

// Git for Windows' git-bash.exe runs `bash --login -i` with the words after its own options; `--command` replaces what it runs.
const GIT_BASH_OPTION = /^--(?:cd=[\s\S]*|cd-to-home|no-cd|hide|no-hide|needs-console|no-needs-console|minimal-search-path)$/;

type HostParameter = 'command' | 'encoded' | 'file' | 'folder' | 'value' | 'switch' | 'noexit';

// pwsh 7's and Windows PowerShell 5.1's command-line parameters (about_Pwsh, about_PowerShell_exe): each name, the shortest
// prefix of it they bind, and what it takes. 5.1's -Version takes a value; pwsh 7's prints the version and runs nothing.
const PS_HOST_PARAMETERS: ReadonlyArray<readonly [string, string, HostParameter]> = [
  ['command', 'c', 'command'], ['commandwithargs', 'commandw', 'command'], ['cwa', 'cwa', 'command'], ['file', 'f', 'file'],
  ['encodedcommand', 'e', 'encoded'], ['ec', 'ec', 'encoded'], ['workingdirectory', 'wo', 'folder'], ['wd', 'wd', 'folder'],
  ['executionpolicy', 'ex', 'value'], ['ep', 'ep', 'value'], ['inputformat', 'in', 'value'], ['if', 'if', 'value'],
  ['outputformat', 'o', 'value'], ['of', 'of', 'value'], ['windowstyle', 'w', 'value'], ['configurationname', 'config', 'value'],
  ['configurationfile', 'configurationf', 'value'], ['custompipename', 'cus', 'value'], ['encodedarguments', 'encodeda', 'value'],
  ['ea', 'ea', 'value'], ['settingsfile', 'settings', 'value'], ['psconsolefile', 'psc', 'value'], ['version', 'v', 'value'],
  ['noprofile', 'nop', 'switch'], ['nologo', 'nol', 'switch'], ['noninteractive', 'noni', 'switch'], ['noexit', 'noe', 'noexit'],
  ['noprofileloadtime', 'noprofilel', 'switch'], ['sta', 'sta', 'switch'], ['mta', 'mta', 'switch'], ['interactive', 'i', 'switch'],
  ['login', 'l', 'switch'], ['sshservermode', 'sshs', 'switch'], ['help', 'h', 'switch'], ['?', '?', 'switch'],
];

/** What a PowerShell host's parameter takes; undefined for a name no entry or several kinds of entry bind. */
function hostParameter(name: string): HostParameter | undefined {
  const kinds = new Set(PS_HOST_PARAMETERS.filter(([full, shortest]) => full.startsWith(name) && name.length >= shortest.length).map(([, , kind]) => kind));
  return kinds.size === 1 ? [...kinds][0] : undefined;
}

/** What a PowerShell host's command line runs (`hostTexts`). */
interface HostTexts {
  /** The index each run of words joined to the end starts at. */
  readonly runs: readonly number[];
  /** Of `runs`, each `-File` script's, whose later words are the script's arguments, never code. */
  readonly files: readonly number[];
  /** Each `-EncodedCommand` value's index. */
  readonly encoded: readonly number[];
  /** Each `-WorkingDirectory` value's index. */
  readonly folders: readonly number[];
  /** It may read its commands from its standard input. */
  readonly stdin: boolean;
  /** A computed word stands where a parameter may, so what it runs is unknown. */
  readonly undecided: boolean;
}

/** The text a `pwsh` or `powershell` command line runs (`words[0]` the host); docs/permissions.md "Control files". */
function hostTexts(words: ReadonlyArray<string | undefined>): HostTexts {
  const runs: number[] = [];
  const files: number[] = [];
  const encoded: number[] = [];
  const folders: number[] = [];
  // after a parameter neither PowerShell binds, any word may be its value, so each later parameter is read as one too
  let lost = false;
  let stdin = true;
  let noExit = false;
  for (let k = 1; k < words.length; k++) {
    const word = words[k]?.trim();
    if (word === '') continue;
    if (word === undefined) return { runs: [1], files: [], encoded, folders, stdin: true, undecided: true };
    const parameter = /^[-\u2013\u2014\u2015/][-\u2013\u2014\u2015]?([^:]*)$/.exec(word);
    if (parameter === null && !/^[-\u2013\u2014\u2015/]/.test(word)) {
      if (lost) continue;
      runs.push(k);
      stdin = false;
      break;
    }
    const kind = parameter === null ? undefined : hostParameter(parameter[1]!.toLowerCase());
    if (kind === undefined) {
      if (!lost) runs.push(1);
      lost = true;
      continue;
    }
    if (kind === 'command' || kind === 'file') {
      if (k + 1 < words.length) runs.push(k + 1);
      if (k + 1 < words.length && kind === 'file' && !lost) files.push(k + 1);
      // `-Command -` and `-File -` read the commands from the input
      if (words[k + 1] !== undefined && words[k + 1] !== '-') stdin = false;
      if (lost) continue;
      break;
    }
    if (kind === 'noexit') noExit = true;
    if (kind === 'switch' || kind === 'noexit' || k + 1 >= words.length) continue;
    if (kind === 'encoded') {
      encoded.push(k + 1);
      stdin = false;
    }
    if (kind === 'folder') folders.push(k + 1);
    if (!lost) k++;
  }
  // -NoExit reads commands from its input after it runs its text
  return { runs, files, encoded, folders, stdin: stdin || noExit || lost, undecided: false };
}

// PowerShell text that may run its standard input: `$input`, the console's input, or code or a shell it starts.
const PS_INPUT_RUNNERS = /\$input\b|\[(?:system\.)?console\]|\bread-host\b|\b(?:iex|invoke-expression|pwsh|powershell|bash|sh|zsh|dash|ksh|ash|mksh|lksh|oksh|pdksh|ksh93|yash|posh|rbash|csh|tcsh|fish|busybox|cmd|xargs|python[\d.]*|py|node|perl|ruby|php)(?:\.exe)?\b/i;
// bash's commands that run text they read, which may be the input: `eval "$(cat)"`, `source /dev/stdin`.
const BASH_INPUT_RUNNERS: ReadonlySet<string> = new Set(['eval', 'source', '.', 'exec']);

/** The shell that runs bash text's standard input as code, or that bash text may, or undefined where none does. */
function bashTextRunsInput(text: string, depth: number): ShellKind | 'cmd' | undefined {
  if (depth > MAX_SHELL_DEPTH) return 'bash';
  const structure = parseShellStructure(text);
  if (structure.unparsable) return 'bash';
  const segments: ShellSegment[] = [];
  const collect = (parsed: ShellStructure): void => {
    for (const segment of parsed.segments) {
      segments.push(segment);
      segment.substitutions.forEach(collect);
    }
  };
  collect(structure);
  for (const { words } of segments) {
    if (words.length === 0) continue;
    if (words[0] === undefined || BASH_INPUT_RUNNERS.has(words[0])) return 'bash';
    const reader = innerCommands(words, words, 'bash', depth + 1).stdin;
    if (reader !== undefined) return reader;
    const stdin = argumentRoles(words, 'bash')?.stdin;
    if (stdin === 'code' || stdin === 'shell') return 'bash';
  }
  return undefined;
}

/**
 * The shell text a command runs through its wrappers, xargs and `find -exec` included, and the commands find runs; texts are
 * taken from `written`. `stdin`: the shell that runs its standard input as code, a host reading its commands from there (bash
 * with neither `-c` nor a script or with `-s`, PowerShell with no text, `-Command -`, `-File -` or `-NoExit`, cmd without `/c`
 * or `/r`) or a text that may run it (`bash -c bash`); `host`: a shell host is among the commands, so `stdin` alone says
 * whether its input runs; `stdinWords`: the positional parameters bash gives that input; `input`: the code xargs makes of its
 * input; `replaced`: the other words holding xargs' or find's replace string.
 * A text in a word the check cannot read, or after a word that may be an option no table reads, is undecided
 * (`ShellText.undecided`). Under PowerShell and cmd a program's name is matched without case.
 */
export function innerCommands(
  words: ReadonlyArray<string | undefined>,
  written: ReadonlyArray<string | undefined>,
  dialect: ShellKind | 'cmd' = 'bash',
  depth = 0,
): { readonly texts: readonly ShellText[]; readonly commands: readonly InnerCommand[]; readonly stdin?: ShellKind | 'cmd'; readonly stdinFlavor?: ShellFlavor; readonly stdinWords?: PositionalWords; readonly host?: true; readonly input?: readonly InputCode[]; readonly replaced?: readonly ReplacedWord[] } {
  const texts: ShellText[] = [];
  const commands: InnerCommand[] = [];
  const input: InputCode[] = [];
  const replaced: ReplacedWord[] = [];
  const names: ShellKind = dialect === 'bash' ? 'bash' : 'powershell';
  let stdin: ShellKind | 'cmd' | undefined;
  let stdinFlavor: ShellFlavor | undefined;
  let stdinWords: PositionalWords | undefined;
  let hosted = false;
  /** The code xargs makes of its input for the command its words from `from` run (`InputCode`). */
  const xargsInput = (from: number, end: number, xargs: Unwrapped, user: UserSwitch | undefined, unknownFolder: boolean, depth: number): InputCode[] => {
    const program = from + wrapping(words.slice(from, end), names).names.at(-1)!;
    const command = words.slice(program, end);
    const text = written.slice(program, end);
    const base = { fromFile: xargs.argFile === true, user, unknownFolder, ...(xargs.delimiter === undefined ? {} : { delimiter: xargs.delimiter }) };
    const replace = xargs.replace;
    if (replace !== undefined) {
      const code = codeWords(command, text, names);
      text.forEach((word, k) => {
        if (word?.includes(replace) === true && !code.some((c) => c.k === k)) replaced.push({ k: program + k, replace, fromFile: base.fromFile, ...(xargs.delimiter === undefined ? {} : { delimiter: xargs.delimiter }) });
      });
      return code.flatMap(({ k, kind }) => (text[k]?.includes(replace) === true ? [{ ...base, ...kind, template: text[k]!, replace }] : []));
    }
    // xargs appends its input's words, so the input is code where one more word would be, or where a shell's text runs its arguments
    const appended = codeWords([...command, APPENDED_INPUT], [...text, APPENDED_INPUT], names).find(({ k }) => k === command.length);
    if (appended !== undefined) return [{ ...base, ...appended.kind }];
    const scripts = codeWords(command, text, names).filter(({ k, kind }) => kind.code !== true && kind.dialect === undefined && text[k] !== undefined);
    return scripts.some(({ k }) => runsArguments(text[k]!, depth + 1)) ? [base] : [];
  };
  // `appended`: xargs adds its input's words to the words from `start`; `replacing`: xargs or find puts its items for this string
  const walk = (start: number, end: number, user: UserSwitch | undefined, unknownFolder: boolean, depth: number, appended?: XargsInput, replacing?: ReplaceInput): void => {
    if (depth > MAX_SHELL_DEPTH) return;
    const slice = words.slice(start, end);
    const textOf = (parts: ReadonlyArray<number | string>): string | undefined => {
      const pieces = parts.map((part) => (typeof part === 'string' ? part : written[start + part]));
      return pieces.every((piece) => piece !== undefined) ? pieces.join(' ') : undefined;
    };
    const push = (parts: ReadonlyArray<number | string>, by: UserSwitch | undefined, splits = false, extra: Partial<ShellText> = {}): void => {
      const found = textOf(parts);
      // items from a file or find's paths are unknown; xargs' known input in a code word is `InputCode`'s
      const text = found !== undefined && replacing?.fromFile === true ? found.replaceAll(replacing.replace, extra.dialect === 'cmd' ? COMPUTED_TEXT : '$()') : found;
      if (text !== undefined) texts.push({ text: splits ? text.replace(/\\_/g, ' ') : text, user: by, unknownFolder, ...extra });
      else texts.push({ text: '', user: by, unknownFolder, ...extra, undecided: true });
    };
    const name = slice[0];
    // PowerShell's call and dot-source operators run the command named after them
    if (dialect === 'powershell' && (name === '&' || name === '.')) {
      walk(start + 1, end, user, unknownFolder, depth + 1, appended, replacing);
      return;
    }
    if (name !== undefined && programName(name, names) === 'parallel') {
      parallelJobs(slice, (k) => written[start + k], (parts, extra) => push(parts, user, false, extra), (code) => input.push({ ...code, user, unknownFolder: unknownFolder || code.unknownFolder }));
      return;
    }
    const wrapped = unwrap(slice, names);
    if (wrapped === 'unknown') return;
    if (wrapped !== undefined) {
      const by = wrapped.user ?? user;
      if (wrapped.text !== undefined) push(wrapped.text, by, wrapped.splits === true);
      if (wrapped.appends && wrapped.at < slice.length) input.push(...xargsInput(start + wrapped.at, end, wrapped, by, unknownFolder, depth));
      // with a replace string xargs puts its input only where the string stands
      const items: XargsInput = { fromFile: wrapped.argFile === true, ...(wrapped.delimiter === undefined ? {} : { delimiter: wrapped.delimiter }) };
      const adds = !wrapped.appends ? appended : wrapped.replace === undefined ? items : undefined;
      if (wrapped.at < slice.length) walk(start + wrapped.at, end, by, unknownFolder, depth + 1, adds, wrapped.replace === undefined ? replacing : { ...items, replace: wrapped.replace });
      return;
    }
    // a POSIX shell's positional parameters; `name`: the shell's name as written, undefined where computed
    const given = (positional: ReadonlyArray<string | undefined>, name: string | undefined): PositionalWords => ({
      positional,
      ...(name === undefined ? {} : { shellName: name }),
      ...(replacing !== undefined && positional.some((word) => word?.includes(replacing.replace) === true) ? { replacing } : {}),
    });
    // the shell texts of a bash host's words (`at(j)` the index in `slice` of its word j), and for fish each also with its escapes read
    const bashHost = (shellWords: ReadonlyArray<string | undefined>, at: (j: number) => number, name: string | undefined): ReturnType<typeof parsedRoles> => {
      const from = texts.length;
      const parsed = parsedRoles(shellWords, 'bash', 0);
      const flavor = shellFlavor(shellWords[0]);
      const extra = flavor === undefined ? {} : { flavor };
      // a POSIX shell's `-c` text gets the words after it as its positional parameters, and those xargs appends unless it runs them as code, which `InputCode` reads
      const positional = (j: number): Partial<ShellText> => {
        if (flavor === 'fish' || parsed === undefined || !parsed.operands.includes(j)) return {};
        const text = written[start + at(j)];
        const adds = appended !== undefined && text !== undefined && !runsArguments(text, depth + 1);
        // where the text runs the items xargs appends, `InputCode` reads them, so no word stands for its name
        return { ...given(parsed.operands.filter((k) => k > j).map((k) => written[start + at(k)]), appended !== undefined && !adds ? '' : name), ...(adds ? { appended } : {}) };
      };
      if (parsed !== undefined) parsed.roles.forEach((role, j) => role === 'shell' && push(parsed.values.has(j) ? [parsed.values.get(j)!] : [at(j)], user, false, { ...extra, ...positional(j) }));
      else for (const j of unknownHostTexts(shellWords)) push([at(j)], user, false, extra);
      if (shellWords[0] === 'fish') {
        for (const text of texts.slice(from)) {
          // fish reads `\Xhh` as `\xhh`
          const decoded = text.undecided ? text.text : ansiCText(text.text.replace(/\\([\\X])/g, (whole, c: string) => (c === 'X' ? '\\x' : whole)));
          if (decoded === undefined) texts.push({ ...text, undecided: true });
          else if (decoded !== text.text) texts.push({ ...text, text: decoded });
        }
      }
      return parsed;
    };
    const program = name === undefined ? undefined : programName(name, names);
    // busybox runs the applet its first word names
    if (program === 'busybox') {
      walk(start + 1, end, user, unknownFolder, depth + 1, appended, replacing);
      return;
    }
    // mintty and git-bash run their command in a terminal of their own, whose input is no pipe's
    if (program === 'mintty' || program === 'git-bash') {
      const kept = stdin;
      const from = texts.length;
      const terminal = program === 'mintty' ? minttyWords(slice) : gitBashWords(slice);
      if (terminal.unknown) push([], user, false, { undecided: true });
      for (const k of terminal.starts) {
        if (program === 'mintty') {
          walk(start + k, end, user, unknownFolder, depth + 1);
        } else {
          hosted = true;
          bashHost(['bash', ...slice.slice(k)], (j) => (j === 0 ? 0 : k - 1 + j), undefined);
        }
      }
      stdin = kept;
      for (let n = from; n < texts.length; n++) texts[n] = { ...texts[n]!, folders: [...(texts[n]!.folders ?? []), ...terminal.folders] };
      return;
    }
    const host = name === undefined ? undefined : shellHost(name, names);
    if (dialect === 'bash' && name === 'eval') push(slice.slice(1).map((_, k) => k + 1), user);
    else if (host?.dialect === 'bash') {
      hosted = true;
      const parsed = bashHost([host.name, ...slice.slice(1)], (j) => j, written[start]);
      if (stdin === undefined) {
        stdin = bashHostInput(slice, parsed, (k) => written[start + k], depth);
        if (stdin === 'bash') stdinFlavor = shellFlavor(host.name);
        // with `-s`, or with no script, its input gets its name and the words after its options; a script `/dev/stdin` is its own `$0`
        if (stdin === 'bash' && stdinFlavor !== 'fish' && parsed !== undefined && !parsed.roles.includes('shell')) {
          const operands = parsed.operands.filter((k, n) => !(n === 0 && slice[k] === '-'));
          const named = operands.length === 0 || slice.slice(1, parsed.operands[0]).some((word) => /^-[^-]*s/.test(word ?? ''));
          stdinWords = { ...given([...(named ? [written[start]] : []), ...operands.map((k) => written[start + k])], written[start]), ...(appended === undefined ? {} : { appended }) };
        }
      }
    } else if (host?.dialect === 'powershell') {
      hosted = true;
      const { runs, files, encoded, folders, stdin: reads, undecided } = hostTexts(slice);
      const extra = { dialect: 'powershell' as const, ...(folders.length > 0 ? { folders: folders.map((k) => written[start + k]) } : {}) };
      if (undecided) texts.push({ text: slice.slice(1).map((_, k) => written[start + 1 + k] ?? '$()').join(' '), user, unknownFolder, ...extra, undecided: true });
      // a `-File` script's arguments are words it is given, which PowerShell reads as a computed argument where the check cannot
      const runWords = (from: number): Array<number | string> => slice.slice(from).map((_, k) => (files.includes(from) && k > 0 && !readable(written[start + from + k]) ? '$()' : from + k));
      for (const from of undecided ? [] : runs) push(runWords(from), user, false, extra);
      for (const k of encoded) push([k], user, false, { ...extra, encoded: true });
      const ran = runs.map((from) => textOf(runWords(from)));
      if (reads || ran.some((text) => text === undefined || PS_INPUT_RUNNERS.test(text))) stdin ??= 'powershell';
    } else if (host?.dialect === 'cmd') {
      hosted = true;
      // cmd's switches come before the one that runs the rest of its command line
      const at = slice.findIndex((word, k) => k > 0 && (word === undefined || !word.startsWith('/') || CMD_RUNS.test(word)));
      const runs = at < 0 ? undefined : CMD_RUNS.exec(slice[at] ?? '');
      const switchLetter = runs?.[0].replace(/^\/+/, '')[0]?.toLowerCase();
      if (switchLetter !== 'c' && switchLetter !== 'r') stdin ??= 'cmd';
      const args = { dialect: 'cmd' as const, args: slice.slice(1).map((_, k) => written[start + 1 + k]) };
      // a computed word among the switches may be the one that runs the rest
      if (at >= 0 && slice[at] === undefined) push([at], user, false, { ...args, undecided: true });
      else if (runs) push([...(runs[1] === '' ? [] : [runs[1]!]), ...slice.slice(at + 1).map((_, k) => at + 1 + k)], user, false, args);
    } else if (dialect === 'bash' && name === 'find') {
      for (let k = 1; k < slice.length; k++) {
        if (!FIND_EXEC.test(slice[k] ?? '')) continue;
        let stop = k + 1;
        while (stop < slice.length && slice[stop] !== ';' && !(slice[stop] === '+' && slice[stop - 1] === '{}')) stop++;
        const elsewhere = unknownFolder || slice[k]!.endsWith('dir');
        commands.push({ words: slice.slice(k + 1, stop), unknownFolder: elsewhere });
        for (let j = k + 1; j < stop; j++) if (slice[j] !== '{}' && written[start + j]?.includes('{}') === true) replaced.push({ k: start + j, ...FIND_REPLACE });
        // with `{} +` find puts as many paths as fit for `{}`, so the words after it are unknown
        walk(start + k + 1, start + stop, user, elsewhere, depth + 1, slice[stop] === '+' ? { fromFile: true } : undefined, FIND_REPLACE);
        k = stop;
      }
    }
  };
  walk(0, words.length, undefined, false, depth);
  return { texts, commands, ...(stdin === undefined ? {} : { stdin }), ...(stdinFlavor === undefined ? {} : { stdinFlavor }), ...(stdinWords === undefined ? {} : { stdinWords }), ...(hosted ? { host: true as const } : {}), ...(input.length > 0 ? { input } : {}), ...(replaced.length > 0 ? { replaced } : {}) };
}

/** What runs a code word: shell text of `dialect` (bash's when absent, `encoded` as `ShellText`'s), or an interpreter's code. */
export interface CodeKind {
  readonly code?: true;
  readonly dialect?: 'powershell' | 'cmd';
  readonly encoded?: true;
}

// A word standing for the input xargs appends to a command's words.
const APPENDED_INPUT = '\u0006';
// What `TextScan` writes for a value no text gives; a word holding it is one the check cannot read.
export const UNREAD_TEXT = '\u0004';

/** Whether a word's text is known. */
function readable(word: string | undefined): boolean {
  return word !== undefined && !word.includes(UNREAD_TEXT);
}

/** The words of a command that are code, each with what runs it (`CodeKind`); every word after a computed name may be. */
function codeWords(command: ReadonlyArray<string | undefined>, text: ReadonlyArray<string | undefined>, dialect: ShellKind): Array<{ readonly k: number; readonly kind: CodeKind }> {
  const each = (from: number, kind: CodeKind = {}): Array<{ k: number; kind: CodeKind }> => command.slice(from).map((_, n) => ({ k: from + n, kind }));
  const name = command[0];
  if (name === undefined || (dialect === 'bash' && name === 'eval')) return each(1);
  const host = shellHost(name, dialect);
  if (host?.dialect === 'bash') {
    const shellWords = [host.name, ...command.slice(1)];
    const parsed = parsedRoles(shellWords, 'bash', 0);
    return (parsed === undefined ? unknownHostTexts(shellWords) : parsed.roles.flatMap((role, k) => (role === 'shell' ? [k] : []))).map((k) => ({ k, kind: {} }));
  }
  if (host?.dialect === 'powershell') {
    const { runs, files, encoded, undecided } = hostTexts(command);
    const kind = { dialect: 'powershell' as const };
    if (undecided) return each(1, kind);
    return [...runs.flatMap((from) => (files.includes(from) ? [] : each(from, kind))), ...encoded.map((k) => ({ k, kind: { ...kind, encoded: true as const } }))];
  }
  if (host?.dialect === 'cmd') {
    const at = command.findIndex((word, k) => k > 0 && (word === undefined || !word.startsWith('/') || CMD_RUNS.test(word)));
    return at < 0 ? [] : each(at, { dialect: 'cmd' });
  }
  const parsed = parsedRoles(command, dialect, 0);
  return (parsed?.roles ?? []).flatMap((role, k) => (k === 0 || text[k] === undefined ? [] : role === 'code' ? [{ k, kind: { code: true as const } }] : role === 'shell' ? [{ k, kind: {} }] : []));
}

/**
 * The words of a shell host the role table cannot read that may be its text: after a computed word or an option no table
 * reads, which may be `-c` or take the next word, each later word, and after `-c` the computed word itself.
 */
function unknownHostTexts(words: ReadonlyArray<string | undefined>): number[] {
  let at = 1;
  while (at < words.length - 1 && parsedRoles(words.slice(0, at + 1), 'bash', 0) !== undefined) at++;
  const afterC = words.slice(1, at).some((word) => /^-[^-]*c/.test(word ?? ''));
  return [...(afterC && words[at] === undefined ? [at] : []), ...words.slice(at + 1).map((_, n) => at + 1 + n)];
}

/**
 * Whether word `k` of a bash command stands where the command's name, a wrapper's option or command, a bash host's option, or
 * any of find's words may: a computed word that splits there may be `-c` and the text it runs, or find's `-exec` and a command.
 */
export function optionPosition(words: ReadonlyArray<string | undefined>, k: number): boolean {
  const before = words.slice(0, k);
  if (k === 0 || before.includes(undefined)) return true;
  const at = wrapping(before, 'bash').names.at(-1)!;
  const name = before[at]!;
  if (name === 'parallel') {
    const head = getopt(before.slice(at), WRAPPERS.get('parallel')!, true);
    return head === 'unknown' || head.operands.length === 0;
  }
  if (WRAPPERS.has(name) || name === 'find') return true;
  const host = shellHost(name, 'bash');
  if (host?.dialect !== 'bash') return false;
  const options = before.slice(at + 1);
  // after `--` the words are a script and its arguments
  if (options.includes('--')) return false;
  const parsed = parsedRoles([host.name, ...options], 'bash', 0);
  return parsed === undefined || parsed.operands.length === 0;
}

/** The shell whose text a bash host by this name runs that bash's reading misses (`ShellText.flavor`). */
function shellFlavor(name: string | undefined): ShellFlavor | undefined {
  return name === 'csh' || name === 'tcsh' ? 'csh' : name === 'fish' ? 'fish' : undefined;
}

// GNU parallel's input sources: words (`:::`, `:::+`) or the lines of files (`::::`, `::::+`).
const PARALLEL_SOURCES = /^::::?\+?$/;
/** The mark around the kind of a replacement string in `ParallelJob.template` (`{.}` as `.`, `{= =}` as `=`). */
export const PARALLEL_SLOT = '\u0007';
const PARALLEL_SLOTS = new RegExp(`${PARALLEL_SLOT}([^${PARALLEL_SLOT}]*)${PARALLEL_SLOT}`, 'g');
// GNU parallel's replacement strings, each also after a source's number (`{1/}`), and its `{= perl =}`.
const PARALLEL_REPLACEMENTS = /\{\d*(\/\/|\/\.|[./#%])?\}|\{=[\s\S]*?=\}/g;
const MAX_PARALLEL_TEXTS = 256;

/**
 * What GNU parallel runs through its shell (docs/permissions.md "Control files"): items of `:::` words as texts (`push`),
 * items of its input or a file as `InputCode` (`read`), and an option no table reads, a computed command word or past
 * MAX_PARALLEL_TEXTS as undecided.
 */
function parallelJobs(
  words: ReadonlyArray<string | undefined>,
  written: (k: number) => string | undefined,
  push: (parts: ReadonlyArray<number | string>, extra: Partial<ShellText>) => void,
  read: (code: Omit<InputCode, 'user'>) => void,
): void {
  const head = getopt(words, WRAPPERS.get('parallel')!, true);
  if (head === 'unknown') {
    push([], { undecided: true });
    return;
  }
  const operands = words.slice(head.end).map((_, n) => head.end + n);
  const sourceAt = operands.findIndex((k) => PARALLEL_SOURCES.test(words[k] ?? ''));
  const command = (sourceAt < 0 ? operands : operands.slice(0, sourceAt)).map(written);
  if (!command.every(readable)) {
    push([], { undecided: true });
    return;
  }
  const replace = replaceString(head.given);
  const marked = (text: string): string => (replace === undefined ? text : text.replaceAll(replace, `${PARALLEL_SLOT}${PARALLEL_SLOT}`))
    .replace(PARALLEL_REPLACEMENTS, (whole, kind?: string) => `${PARALLEL_SLOT}${whole.startsWith('{=') ? '=' : kind ?? ''}${PARALLEL_SLOT}`);
  const quote = head.given.some((g) => g.option.short === 'q');
  const job: ParallelJob = {
    template: command.length === 0 ? undefined : marked(command.map((word) => (quote ? shellQuoted(word!) : word!)).join(' ')),
    multiple: head.given.some((g) => g.option.short !== undefined && 'nNXm'.includes(g.option.short)),
  };
  const folders = head.given.filter((g) => g.option.role === 'chdir').map((g) => g.value);
  const argFile = head.given.some((g) => g.option.long === 'arg-file');
  if (sourceAt < 0) {
    read({ fromFile: argFile, unknownFolder: folders.length > 0, delimiter: inputDelimiter(head.given) ?? '\\n', parallel: job });
    return;
  }
  // each job takes one item of each source, every combination of them
  let files = argFile;
  const sources: Array<Array<string | undefined>> = [];
  for (const k of operands.slice(sourceAt)) {
    const word = words[k];
    if (word !== undefined && PARALLEL_SOURCES.test(word)) {
      files ||= word.startsWith('::::');
      sources.push([]);
    } else {
      sources.at(-1)!.push(readable(written(k)) ? written(k) : undefined);
    }
  }
  let combinations: string[][] | undefined = files || sources.some((source) => source.includes(undefined)) ? undefined : [[]];
  for (const source of sources) {
    combinations = combinations?.flatMap((before) => source.map((item) => [...before, item!]));
    if (combinations !== undefined && combinations.length > MAX_PARALLEL_TEXTS) return push([], { undecided: true });
  }
  const texts = parallelCommands(job, combinations?.map((items) => items.join(' ')));
  const extra: Partial<ShellText> = folders.length > 0 ? { folders } : {};
  if (texts === undefined) push([], { ...extra, undecided: true });
  else for (const text of texts) push([text], extra);
}

/**
 * The bash texts GNU parallel's job runs for `items`, each slot given each item, or each run of items for a job that takes
 * several, quoted as parallel quotes it and as written; an unknown item (`items` undefined) as a computed part. Undefined
 * where an unknown item is the whole command line, or past MAX_PARALLEL_TEXTS.
 */
export function parallelCommands(job: ParallelJob, items: readonly string[] | undefined): string[] | undefined {
  const { template } = job;
  if (items === undefined) {
    if (template === undefined || template.replace(PARALLEL_SLOTS, '').trim() === '') return undefined;
    return [template.includes(PARALLEL_SLOT) ? template.replace(PARALLEL_SLOTS, '$()') : `${template} $()`];
  }
  const groups = job.multiple ? items.flatMap((_, i) => items.slice(i).map((__, n) => items.slice(i, i + n + 1))) : items.map((item) => [item]);
  if (groups.length > MAX_PARALLEL_TEXTS) return undefined;
  const texts = new Set<string>();
  for (const group of groups) {
    if (template === undefined) {
      texts.add(group.join(' '));
      continue;
    }
    for (const quote of [shellQuoted, (text: string): string => text]) {
      const put = (kind: string): string => group.map((item) => quote(parallelPart(item, kind))).join(' ');
      texts.add(template.includes(PARALLEL_SLOT) ? template.replace(PARALLEL_SLOTS, (_, kind: string) => (kind === '=' ? '$()' : put(kind))) : `${template} ${put('')}`);
    }
  }
  return texts.size > MAX_PARALLEL_TEXTS ? undefined : [...texts];
}

/**
 * GNU parallel's words where its items are words of its own (`:::`): its options as `WRAPPERS` reads them, its command's
 * words shell text, the separators data and the items or the files holding them paths; undefined where it reads its input.
 */
function parallelRoles(words: ReadonlyArray<string | undefined>): (ArgumentRoles & { readonly operands: readonly number[] }) | undefined {
  const head = getopt(words, WRAPPERS.get('parallel')!, true);
  if (head === 'unknown' || !words.slice(head.end).some((word) => PARALLEL_SOURCES.test(word ?? ''))) return undefined;
  const { roles, values } = optionRoles(head.given, head.end);
  let items = false;
  for (let k = head.end; k < words.length; k++) {
    const separator = PARALLEL_SOURCES.test(words[k] ?? '');
    items ||= separator;
    roles[k] = separator ? 'data' : items ? 'path' : 'shell';
  }
  return { roles, values, stdin: undefined, cmdlet: false, shallow: false, history: false, workTree: false, keeps: false, operands: words.slice(head.end).map((_, n) => head.end + n) };
}

/** What a GNU parallel replacement string of `kind` makes of an item: itself, without its extension, its base name, its folder, the job's number. */
function parallelPart(item: string, kind: string): string {
  const base = item.replace(/^.*\//, '');
  if (kind === '.') return item.replace(/\.[^./]*$/, '');
  if (kind === '/') return base;
  if (kind === '//') return item.includes('/') ? item.replace(/\/[^/]*$/, '') : '.';
  if (kind === '/.') return base.replace(/\.[^.]*$/, '');
  if (kind === '#' || kind === '%') return '1';
  return item;
}

/** `text` as one bash word. */
function shellQuoted(text: string): string {
  return /^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
}

/** What mintty runs: each word after it that is no option may be the program it starts, in each `--dir` folder; `unknown` for a computed word. */
function minttyWords(words: ReadonlyArray<string | undefined>): { readonly starts: number[]; readonly folders: Array<string | undefined>; readonly unknown: boolean } {
  const starts: number[] = [];
  const folders: Array<string | undefined> = [];
  for (let k = 1; k < words.length; k++) {
    const word = words[k];
    if (word === undefined) return { starts, folders, unknown: true };
    if (word === '--dir') folders.push(words[k + 1]);
    else if (word.startsWith('--dir=')) folders.push(word.slice('--dir='.length));
    else if (!word.startsWith('-')) starts.push(k);
  }
  return { starts, folders, unknown: false };
}

/** The word bash's own words start at after git-bash's options, and the folders it starts in; `unknown` where a word may change what it runs. */
function gitBashWords(words: ReadonlyArray<string | undefined>): { readonly starts: number[]; readonly folders: string[]; readonly unknown: boolean } {
  const folders: string[] = [];
  let k = 1;
  for (; k < words.length && words[k] !== undefined && GIT_BASH_OPTION.test(words[k]!); k++) {
    if (words[k]!.startsWith('--cd=')) folders.push(words[k]!.slice('--cd='.length));
    else if (words[k] === '--cd-to-home') folders.push('~');
  }
  return { starts: [k], folders, unknown: k < words.length && (words[k] === undefined || words[k]!.startsWith('--command')) };
}

// A positional parameter a shell's text expands: `$1`, `${2}`, `$@`, `$*`, `$0` (the first word after `sh -c TEXT`), fish's and csh's `$argv`.
const POSITIONAL = /\$(?:[@*0-9]|\{[@*0-9]|argv\b)/;

/** Whether shell text runs its positional parameters as code: as a command's name, `eval`'s words, a code word, or a nested shell's text. */
function runsArguments(text: string, depth: number): boolean {
  if (!POSITIONAL.test(text)) return false;
  if (depth > MAX_SHELL_DEPTH) return true;
  const structure = parseShellStructure(text);
  if (structure.unparsable) return true;
  const segments: ShellSegment[] = [];
  const collect = (parsed: ShellStructure): void => {
    for (const segment of parsed.segments) {
      segments.push(segment);
      segment.substitutions.forEach(collect);
    }
  };
  collect(structure);
  return segments.some((segment) => {
    const positional = segment.rawWords.map((raw, k) => segment.words[k] === undefined && POSITIONAL.test(raw));
    if (positional[0] === true || (segment.words[0] === 'eval' && positional.includes(true))) return true;
    const written = segment.words.map((word, k) => word ?? segment.rawWords[k]);
    if (codeWords(segment.words, written, 'bash').some(({ k }) => positional[k] === true)) return true;
    return innerCommands(segment.words, written, 'bash', depth + 1).texts.some((inner) => runsArguments(inner.text, depth + 1));
  });
}

/**
 * The shell that runs a bash host's input as code: bash itself with neither `-c` nor a script, or with `-s` (`-c` wins over
 * it), else the shell its `-c` text may run the input with; any where its options are unknown.
 */
function bashHostInput(words: ReadonlyArray<string | undefined>, parsed: { readonly roles: readonly ArgumentRole[]; readonly operands: readonly number[] } | undefined, written: (k: number) => string | undefined, depth: number): ShellKind | 'cmd' | undefined {
  if (parsed === undefined) return 'bash';
  const at = parsed.roles.indexOf('shell');
  if (at >= 0) {
    const text = written(at);
    return text === undefined ? 'bash' : bashTextRunsInput(text, depth + 1);
  }
  // a first operand `-` ends the options, as `--` does
  const operands = parsed.operands.filter((k, n) => !(n === 0 && words[k] === '-'));
  const options = words.slice(1, parsed.operands[0] ?? words.length);
  // a script that is the standard input runs it (`sh /dev/stdin`)
  const script = operands[0] === undefined ? undefined : words[operands[0]];
  return operands.length === 0 || options.some((word) => /^-[^-]*s/.test(word ?? '')) || /^\/(?:dev\/stdin|dev\/fd\/0|proc\/self\/fd\/0)$/.test(script ?? '') ? 'bash' : undefined;
}

/** The option `name` of `spec`, never an inherited property of the table object. */
function optionOf(options: Readonly<Record<string, OptionRole>>, name: string): OptionRole | undefined {
  return Object.hasOwn(options, name) ? options[name] : undefined;
}

/** The role of a value attached to `given`: its value's, a data value an `attached` option allows, or undefined. */
function attachedRole(given: OptionRole): ArgumentRole | undefined {
  return given.value ?? (given.attached ? 'data' : undefined);
}

/**
 * What an option word means: its own role, the role of the word after it, and the options it gives; `value`: the value
 * attached to it, which `role` is the role of.
 */
function optionWord(spec: CommandRoles, word: string): { readonly role: ArgumentRole; readonly next?: ArgumentRole; readonly value?: string; readonly given: readonly OptionRole[] } | undefined {
  const options = spec.options ?? {};
  if (spec.parameters) {
    const colon = word.indexOf(':');
    const given = optionOf(options, (colon < 0 ? word : word.slice(0, colon)).toLowerCase());
    if (given === undefined) return undefined;
    if (colon < 0) return { role: 'data', ...(given.value ? { next: given.value } : {}), given: [given] };
    const role = attachedRole(given);
    return role === undefined ? undefined : { role, value: word.slice(colon + 1), given: [given] };
  }
  const whole = optionOf(options, word);
  if (whole !== undefined) return { role: 'data', ...(whole.value ? { next: whole.value } : {}), given: [whole] };
  if (word.startsWith('--')) {
    const eq = word.indexOf('=');
    const given = eq < 0 ? undefined : optionOf(options, word.slice(0, eq));
    const role = given === undefined ? undefined : attachedRole(given);
    return given === undefined || role === undefined ? undefined : { role, value: word.slice(eq + 1), given: [given] };
  }
  // a cluster of single letters; the first that takes a value takes the rest of the word, or the next word
  const given: OptionRole[] = [];
  for (let at = 1; at < word.length; at++) {
    const letter = `-${word[at]}`;
    const option = optionOf(options, letter);
    if (option === undefined) return undefined;
    given.push(option);
    if (option.value !== undefined) return at + 1 < word.length ? { role: option.value, value: word.slice(at + 1), given } : { role: 'data', next: option.value, given };
  }
  return { role: 'data', given };
}

/** The roles `argumentRoles` gives; `values`: the value attached to an option word, which that word's role is the role of. */
export interface ArgumentRoles {
  readonly roles: readonly ArgumentRole[];
  readonly values: ReadonlyMap<number, string>;
  readonly stdin: ArgumentRole | undefined;
  readonly cmdlet: boolean;
  /** Its paths are opened as files, never read below (`CommandRoles.shallow`). */
  readonly shallow: boolean;
  /** It reads the history of the repository the folder it runs in lies in (`CommandRoles.history`). */
  readonly history: boolean;
  /** It copies files of the work tree of the repository the folder it runs in lies in, which no word names (`CommandRoles.workTree`). */
  readonly workTree: boolean;
  /** It stores its data words where a later command can read them back (`CommandRoles.keeps`). */
  readonly keeps: boolean;
}

/**
 * The role of each of a command's words (the command's own name, a wrapped command's and subcommands as `path`), what it does
 * with its standard input and whether it is a PowerShell cmdlet, from `ARGUMENT_ROLES`, a wrapper's command read as if written
 * alone (`WRAPPERS`); undefined for a command, subcommand or option the table does not know, a computed word where an option
 * may stand, or a command given words the text does not show (`xargs`), any of whose words may be a path.
 */
export function argumentRoles(words: ReadonlyArray<string | undefined>, dialect: ShellKind): ArgumentRoles | undefined {
  const parsed = parsedRoles(words, dialect, 0);
  return parsed && { roles: parsed.roles, values: parsed.values, stdin: parsed.stdin, cmdlet: parsed.cmdlet, shallow: parsed.shallow, history: parsed.history, workTree: parsed.workTree, keeps: parsed.keeps };
}

// A pathspec git matches below every folder: a wildcard, or magic (`:/`, `:(glob)`, `:!x`).
const PATHSPEC_PATTERN = /^:|[*?[]/;

/** `argumentRoles` with the indices of the words that are operands, no option nor an option's value. */
function parsedRoles(words: ReadonlyArray<string | undefined>, dialect: ShellKind, depth: number): (ArgumentRoles & { readonly operands: readonly number[] }) | undefined {
  if (words[0] !== undefined && programName(words[0], dialect) === 'parallel') return parallelRoles(words);
  const wrapped = depth > MAX_SHELL_DEPTH ? 'unknown' : unwrap(words, dialect);
  if (wrapped === 'unknown' || wrapped?.appends === true) return undefined;
  if (wrapped !== undefined) {
    const { at } = wrapped;
    if (at >= words.length) return { roles: wrapped.roles, values: wrapped.values, stdin: undefined, cmdlet: false, shallow: false, history: false, workTree: false, keeps: false, operands: [] };
    const inner = parsedRoles(words.slice(at), dialect, depth + 1);
    return inner && {
      roles: [...wrapped.roles, ...inner.roles],
      values: new Map([...wrapped.values, ...[...inner.values].map(([k, value]): [number, string] => [k + at, value])]),
      stdin: inner.stdin,
      cmdlet: false,
      shallow: inner.shallow,
      history: inner.history,
      workTree: inner.workTree,
      keeps: inner.keeps,
      operands: inner.operands.map((k) => k + at),
    };
  }
  const name = words[0];
  if (name === undefined) return undefined;
  const lowered = name.toLowerCase();
  const command = ARGUMENT_ROLES.get(dialect === 'powershell' ? PS_ROLE_ALIASES.get(lowered) ?? lowered : name);
  if (command === undefined || (command.dialect !== undefined && command.dialect !== dialect)) return undefined;
  let spec: CommandRoles = command;
  const roles: ArgumentRole[] = ['path'];
  const values = new Map<number, string>();
  let operands: number[] = [];
  let first = spec.firstOperand;
  let rest = spec.operands;
  let ended = false;
  let deep = false;
  // an option's `workTree`: false once any option keeps the subcommand from the work tree
  let workTreeGiven: boolean | undefined;
  const chdirs: number[] = [];
  for (let k = 1; k < words.length; k++) {
    const word = words[k];
    if (!ended && spec.options !== undefined) {
      if (word === undefined) return undefined;
      if (word === '--' && !spec.parameters) {
        roles.push('data');
        ended = true;
        continue;
      }
      if (/^-./.test(word) || (spec.plusOptions && /^\+./.test(word))) {
        const option = optionWord(spec, word.replace(/^\+/, '-'));
        if (option === undefined) return undefined;
        // with POSIXLY_CORRECT an option after an operand is itself an operand, so neither it nor its value is data; PowerShell binds a parameter anywhere
        const after = operands.length > 0 && spec.parameters !== true;
        roles.push(after ? 'path' : option.role);
        if (option.value !== undefined) values.set(k, option.value);
        const valueAt = option.value !== undefined ? k : option.next !== undefined && k + 1 < words.length ? k + 1 : undefined;
        const value = option.value ?? (valueAt === undefined ? undefined : words[valueAt]);
        if (option.next !== undefined && k + 1 < words.length) roles[++k] = after ? 'path' : option.next;
        for (const given of option.given) {
          if (given.first !== undefined) first = given.first;
          if (given.rest !== undefined) rest = given.rest;
          if (given.ends) ended = true;
          if (given.deep === true || (given.deep !== undefined && (value === undefined || value === given.deep))) deep = true;
          if (given.chdir && valueAt !== undefined && !after) chdirs.push(valueAt);
          if (given.workTree !== undefined && workTreeGiven !== false) workTreeGiven = given.workTree;
        }
        continue;
      }
    }
    if (spec.subcommands !== undefined && operands.length === 0) {
      const sub: CommandRoles | undefined = word !== undefined && Object.hasOwn(spec.subcommands, word) ? spec.subcommands[word] : undefined;
      if (sub === undefined) return undefined;
      roles.push('path');
      spec = sub;
      first = sub.firstOperand;
      rest = sub.operands;
      ended = false;
      operands = [];
      continue;
    }
    operands.push(k);
    roles.push(rest);
    if (spec.optionsEndAtOperand) ended = true;
  }
  // most commands read an option after an operand too, so the operands' roles wait for every option
  operands.forEach((k, n) => {
    roles[k] = n === 0 && first !== undefined ? first : rest;
  });
  const pathspecs = operands.filter((k) => roles[k] === 'path');
  const patterned = pathspecs.some((k) => words[k] === undefined || PATHSPEC_PATTERN.test(words[k]!));
  const unbounded = spec.workTree === 'always' || workTreeGiven === true;
  const workTree = spec.workTree !== undefined && workTreeGiven !== false && (patterned || (unbounded && pathspecs.length === 0));
  // a subcommand that reads only its repository runs in the folder it is given, which the repository's check judges, and walks no other
  if (spec.history || workTree) for (const k of chdirs) roles[k] = 'folder';
  return { roles, values, stdin: spec.stdin, cmdlet: command.cmdlet === true, shallow: spec.shallow === true && !deep, history: spec.history === true, workTree, keeps: spec.keeps === true, operands };
}

/** The words of a GNU-style command that are operands: no option nor an option's value, and every word after `--`. */
function gnuOperands(args: readonly string[], shortValues: string, longValues: readonly string[]): string[] {
  const found: string[] = [];
  for (let k = 0; k < args.length; k++) {
    const arg = args[k]!;
    if (arg === '--') return [...found, ...args.slice(k + 1)];
    if (arg.startsWith('--')) {
      // an abbreviation of a value option takes the next word, also where it may abbreviate a flag too
      if (!arg.includes('=') && longValues.some((option) => option.startsWith(arg))) k++;
      continue;
    }
    if (arg.length > 1 && arg.startsWith('-')) {
      // the first letter that takes a value takes the rest of the word, or the next word when it ends the cluster
      const at = [...arg.slice(1)].findIndex((letter) => shortValues.includes(letter));
      if (at === arg.length - 2) k++;
      continue;
    }
    found.push(arg);
  }
  return found;
}

/** Whether `find` names a starting point: its first word after `-H`, `-L`, `-P`, `-D` and `-O` that starts no expression. */
function findNamesRoot(args: readonly string[]): boolean {
  let k = 0;
  while (k < args.length && /^-(?:[HLP]+|D|O\d*)$/.test(args[k]!)) k += args[k] === '-D' ? 2 : 1;
  const first = args[k];
  return first !== undefined && !/^[-(!),]/.test(first);
}

const FD_SHORT_VALUES = 'etEdSocjxX';
const FD_LONG_VALUES = ['--extension', '--type', '--exclude', '--max-depth', '--min-depth', '--exact-depth', '--size', '--changed-within', '--changed-before', '--change-newer-than', '--change-older-than', '--newer', '--older', '--owner', '--ignore-file', '--color', '--threads', '--max-results', '--max-buffer-time', '--batch-size', '--path-separator', '--format', '--and', '--base-directory', '--search-path'];

/** Whether `fd` names a folder: an operand after its pattern, or `--search-path`; `-x` and `-X` take every word up to `;`. */
function fdNamesRoot(args: readonly string[]): boolean {
  const kept: string[] = [];
  for (let k = 0; k < args.length; k++) {
    const arg = args[k]!;
    if (arg.startsWith('--search-path')) return true;
    if (/^-(?:[^-]*[xX]|-exec|-exec-batch)$/.test(arg)) {
      while (k + 1 < args.length && args[k + 1] !== ';') k++;
      k++;
      continue;
    }
    kept.push(arg);
  }
  return gnuOperands(kept, FD_SHORT_VALUES, FD_LONG_VALUES).length > 1;
}

const GCI_VALUES = ['path', 'literalpath', 'lp', 'pspath', 'filter', 'include', 'exclude', 'depth', 'attributes', 'erroraction', 'ea', 'errorvariable', 'ev', 'outvariable', 'ov', 'outbuffer', 'ob', 'pipelinevariable', 'pv', 'warningaction', 'wa', 'warningvariable', 'wv', 'informationaction', 'infa', 'informationvariable', 'iv', 'progressaction', 'proga'];
const GCI_SWITCHES = ['recurse', 's', 'force', 'name', 'directory', 'ad', 'file', 'af', 'hidden', 'ah', 'h', 'readonly', 'ar', 'system', 'as', 'followsymlink', 'verbose', 'vb', 'debug', 'db'];

/** Whether `Get-ChildItem` names a folder: `-Path`, `-LiteralPath`, or a positional argument, which binds to `-Path` first. */
function gciNamesRoot(args: readonly string[]): boolean {
  for (let k = 0; k < args.length; k++) {
    const parameter = /^[-\u2013\u2014\u2015]([^:]+)(:?)/.exec(args[k]!);
    if (parameter === null) return true;
    const name = parameter[1]!.toLowerCase();
    if (name === 'lp' || 'literalpath'.startsWith(name) || (name.length > 1 && ('path'.startsWith(name) || 'pspath'.startsWith(name)))) return true;
    // a parameter that may be no switch takes the next word, so a word it may take is never read as a folder
    const isSwitch = GCI_SWITCHES.some((option) => option.startsWith(name)) && !GCI_VALUES.some((option) => option.startsWith(name));
    if (parameter[2] === '' && !isSwitch) k++;
  }
  return false;
}

/**
 * The walkers, beside `ARGUMENT_ROLES`: each tells from its arguments whether it reads the folder it runs in because none of
 * them names a folder (`implicitRoot`). A listing counts too, which the scan's names-only rule then judges.
 */
type WalksHere = (args: readonly string[], words: ReadonlyArray<string | undefined>, dialect: ShellKind, stdin: boolean) => boolean;

// rg's options that read its patterns from standard input (`-f -`), which then is no input it searches.
const RG_PATTERNS_FROM_STDIN = /^(?:--file=-|-[^-]*f-)$/;
const RG_PATTERN_FILE = /^(?:--file|-[^-]*f)$/;

/**
 * rg, and grep recursing: no operand the roles table reads as a path; an option it does not know may hide one or none. rg
 * given a readable standard input (`stdin`) searches that instead, except when it lists files or reads its patterns from it.
 */
const searchWalksHere = (name: string): WalksHere => (args, words, dialect, stdin) => {
  if (!walksFolders(name, args)) return false;
  const parsed = parsedRoles(words, dialect, 0);
  if (parsed === undefined) return true;
  if (parsed.operands.some((k) => parsed.roles[k] === 'path')) return false;
  const consumed = args.some((arg, k) => arg === '--files' || RG_PATTERNS_FROM_STDIN.test(arg) || (RG_PATTERN_FILE.test(arg) && args[k + 1] === '-'));
  return name !== 'rg' || !stdin || consumed;
};
const LS_LONG_VALUES = ['--ignore', '--width', '--tabsize', '--hide', '--format', '--sort', '--time-style', '--block-size', '--quoting-style', '--indicator-style'];
// PowerShell runs `ls` and `dir` as Get-ChildItem on Windows; elsewhere its grammar still leaves no operand unread
const listWalksHere: WalksHere = (args, _words, dialect) => (dialect === 'powershell' ? !gciNamesRoot(args) : gnuOperands(args, 'ITw', LS_LONG_VALUES).length === 0);

const IMPLICIT_ROOTS: ReadonlyMap<string, WalksHere> = new Map<string, WalksHere>([
  ['rg', searchWalksHere('rg')],
  ['grep', searchWalksHere('grep')],
  ['find', (args) => !findNamesRoot(args)],
  ['fd', (args) => !fdNamesRoot(args)],
  ['fdfind', (args) => !fdNamesRoot(args)],
  ...['ls', 'dir', 'vdir'].map((name): [string, WalksHere] => [name, listWalksHere]),
  ['du', (args) => gnuOperands(args, 'dBtX', ['--max-depth', '--block-size', '--threshold', '--exclude-from', '--exclude', '--files0-from', '--time-style']).length === 0],
  ['tree', (args) => gnuOperands(args, 'LPIoHT', ['--charset', '--filelimit', '--timefmt', '--sort', '--gitfile', '--infile', '--hintro', '--houtro']).length === 0],
  ...['get-childitem', 'gci'].map((name): [string, WalksHere] => [name, (args, _words, dialect) => dialect === 'powershell' && !gciNamesRoot(args)]),
]);

/**
 * The folder a walker of `IMPLICIT_ROOTS` reads when no word names one, as if written: `.`, the folder it runs in. Undefined
 * for any other command, and for a walker that names a folder or does not walk; a computed argument may name one or none.
 * A wrapper's command is read as if written alone (`WRAPPERS`), and a wrapper the table cannot follow may run any walker
 * among its words. `stdin`: a pipe, a file, a here-string or a heredoc feeds the command's standard input.
 */
export function implicitRoot(words: ReadonlyArray<string | undefined>, dialect: ShellKind, { stdin }: { readonly stdin: boolean }): '.' | undefined {
  return rootOf(words, dialect, stdin, 0);
}

function rootOf(words: ReadonlyArray<string | undefined>, dialect: ShellKind, stdin: boolean, depth: number): '.' | undefined {
  const walker = (word: string | undefined): WalksHere | undefined => (word === undefined ? undefined : IMPLICIT_ROOTS.get(dialect === 'powershell' ? word.toLowerCase() : word));
  const wrapped = depth > MAX_SHELL_DEPTH ? 'unknown' : unwrap(words, dialect);
  if (wrapped === 'unknown') return words.some((word, k) => k > 0 && walker(word) !== undefined && rootOf(words.slice(k), dialect, false, 0) !== undefined) ? '.' : undefined;
  if (wrapped !== undefined) {
    if (wrapped.at >= words.length) return undefined;
    const { replace } = wrapped;
    const command = words.slice(wrapped.at).map((word) => (replace !== undefined && word?.includes(replace) ? undefined : word));
    return rootOf(command, dialect, stdin && !wrapped.ownStdin, depth + 1);
  }
  const walks = walker(words[0]);
  if (walks === undefined) return undefined;
  const args = words.slice(1);
  if (args.some((arg) => arg === undefined)) return '.';
  return walks(args as string[], words, dialect, stdin) ? '.' : undefined;
}

// ---------------------------------------------------------------------------
// Stage 0 — no-op redirection pre-pass (bash only).
// ---------------------------------------------------------------------------

type ScanState = 'none' | 'single' | 'double';

/** A boundary character before/after a redirection span: unquoted whitespace or a separator. */
function isRedirectionBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === ' ' || ch === '\t' || ch === '|' || ch === ';' || ch === '&';
}

/**
 * Remove provably INERT redirection spans so the unchanged pipeline can classify the remainder. This
 * does NOT relax the stage-1 `>` ban: anything this pass does not positively recognize survives into
 * `scanStructure` and is denied there. That is the fail-closed property, and it is why this function is
 * total — "unrecognized" degrades to "denied downstream", never to an error. Stripping also keeps `>`
 * and `/dev/null` out of stage 4, where they would break the `uniq`/`xxd` positional-count rule.
 *
 * SECURITY INVARIANT: the shell executes the ORIGINAL string; only the STRIPPED string is classified.
 * Every removed span must be a no-op with respect to the filesystem and to process execution.
 *
 * Recognized (each requiring a word boundary on BOTH sides):
 *  - `[fd]>` / `[fd]>>` / `&>` / `&>>` followed by optional whitespace then the bare token `/dev/null`
 *  - `[fd]>&[fd]` — fd duplication (dup2 on an already-open descriptor), so `>/dev/null 2>&1` works
 *
 * Deliberately NOT recognized, each fail-closed:
 *  - `>&WORD` where WORD is not all digits. In bash `cmd >&file` ≡ `cmd &>file` — it CREATES AND WRITES
 *    a file named `file`. `2>&1` is a dup ONLY because the right operand is a digit. This is the
 *    sharpest edge here; loosening the operand to `\S+` would silently permit arbitrary file writes.
 *  - `2>&-` (fd close) — inert, but `-` is not a digit, so the `>` is denied. Over-blocking is correct.
 *  - `>|/dev/null` (noclobber override) — not recognized; denied.
 *  - Every `<` form, including `< /dev/null`. Inert, but a form not stripped is a form not to reason about.
 *  - `NUL` — never accepted. Under cmd.exe semantics it is a real, creatable name, and cmd is not the
 *    shell we spawn (pi requires a real bash on Windows).
 *  - Non-exact spellings. The path must be the bare unquoted token `/dev/null` — not `//dev/null`,
 *    `/dev/./null`, `'/dev/null'`, or `/dev/NULL`. Equivalent spellings are over-blocked on purpose.
 *
 * Two boundary rules that are not cosmetic:
 *  - LEFT BOUNDARY. Bash lexes `[0-9]+` as an IO_NUMBER only when the digits form a complete token. In
 *    `cat foo2>/dev/null` the word is `foo2` and the redirect is a bare `>`; stripping `2>/dev/null`
 *    there would silently rewrite the argument from `foo2` to `foo`. So the fd digits (or `&`, or a bare
 *    `>`) must be preceded by a boundary. Consequently `cmd>/dev/null` with no space is not stripped and
 *    is denied — the model can add a space.
 *  - QUOTES AND BACKSLASH, tracked exactly as `scanStructure` does. `cat foo\>/dev/null` is an escaped
 *    literal `>`, not a redirection; a quote-aware but escape-unaware pass would mangle it. Nothing
 *    inside any quoted region is ever stripped.
 */
export function stripNoOpRedirections(command: string): string {
  // Accumulate into an array and join once. Building a string with `out +=` and then INDEXING it for the
  // boundary check (`out[out.length - 1]`) forces the engine to flatten its rope on every character, so
  // the pass is O(n²): a 200k-char argument costs ~18 seconds of synchronous extension-host time — the
  // editor is frozen for all of it. Same freeze as a catastrophic regex, different cause.
  const out: string[] = [];
  let last = ''; // the previously emitted character, tracked so no indexing is needed
  const emit = (s: string): void => {
    if (s === '') return;
    out.push(s);
    last = s[s.length - 1] as string;
  };
  let state: ScanState = 'none';
  for (let i = 0; i < command.length; i++) {
    const ch = command[i] as string;

    if (state === 'single') {
      emit(ch);
      if (ch === "'") state = 'none';
      continue;
    }

    if (ch === '\\') {
      emit(ch);
      if (i + 1 < command.length) {
        emit(command[i + 1] ?? '');
        i++;
      }
      continue;
    }

    if (state === 'double') {
      emit(ch);
      if (ch === '"') state = 'none';
      continue;
    }

    // none state.
    if (ch === "'") {
      state = 'single';
      emit(ch);
      continue;
    }
    if (ch === '"') {
      state = 'double';
      emit(ch);
      continue;
    }

    // A redirection span may start here only at a word boundary (the previous EMITTED char).
    if ((ch === '>' || ch === '&' || /[0-9]/.test(ch)) && isRedirectionBoundary(out.length === 0 ? undefined : last)) {
      const span = matchNoOpRedirection(command, i);
      if (span !== null) {
        emit(' '); // preserve the token boundary the span occupied
        i = span - 1;
        continue;
      }
    }

    emit(ch);
  }
  return out.join('');
}

/**
 * Try to match a no-op redirection span starting at `start` (already known to sit at a word boundary).
 * Returns the index just past the span, or `null` when nothing is positively recognized. The span must
 * also END at a word boundary, so `ls > /dev/nullx` matches nothing and is denied downstream.
 */
function matchNoOpRedirection(command: string, start: number): number | null {
  let i = start;

  // Optional fd prefix: `[0-9]+` or `&`.
  const ampPrefix = command[start] === '&';
  while (i < command.length && /[0-9]/.test(command[i] as string)) i++;
  if (i === start && ampPrefix) i++;

  if (command[i] !== '>') return null;
  i++;
  const appended = command[i] === '>';
  if (appended) i++;

  // `[fd]>&[fd]` — a dup2 on an already-open descriptor. The right operand must be ALL DIGITS: with any
  // other word, `>&WORD` creates and writes a file.
  if (command[i] === '&') {
    // Recognize EXACTLY `[fd]>&[fd]`. `>>&N` and `&>&N` are syntax errors in bash — matching them would
    // strip a span the shell would never execute, which is a parser differential waiting to become a
    // bypass. The doc above promises one form; honor it literally.
    if (appended || ampPrefix) return null;
    i++;
    const digitsStart = i;
    while (i < command.length && /[0-9]/.test(command[i] as string)) i++;
    if (i === digitsStart) return null;
    return isRedirectionBoundary(command[i]) ? i : null;
  }

  // `… > /dev/null` — optional whitespace, then the bare unquoted token, exactly spelled.
  while (command[i] === ' ' || command[i] === '\t') i++;
  const TARGET = '/dev/null';
  if (command.slice(i, i + TARGET.length) !== TARGET) return null;
  i += TARGET.length;
  return isRedirectionBoundary(command[i]) ? i : null;
}

// ---------------------------------------------------------------------------
// Stage 1 — structural scan (quote-aware single pass, with backslash handling).
// ---------------------------------------------------------------------------

/**
 * Scan the raw command for structural metacharacters that could redirect, substitute, background, or
 * otherwise escape the static token analysis. Returns a DENY verdict naming the offending category, or
 * `null` if the command is structurally clean.
 *
 * Backslash handling is mandatory, not cosmetic: in `cat \' $(evil) \'` the shell treats `\'` as a
 * literal apostrophe (single quotes never open) and EXECUTES the substitution. A backslash-unaware
 * scanner would think the `$(` sits inside single quotes and wrongly allow it. In the none/double states
 * `\` consumes the next char as literal; inside single quotes `\` is itself literal.
 */
function scanStructure(command: string): ReadOnlyVerdict | null {
  let state: ScanState = 'none';
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];

    if (state === 'single') {
      // Single quotes are fully literal — nothing escapes, only a closing quote matters.
      if (ch === "'") state = 'none';
      continue;
    }

    // none or double state: backslash consumes the next character as a literal.
    if (ch === '\\') {
      if (i === command.length - 1) return deny('a trailing backslash is not allowed');
      // bash deletes `\<newline>` as a line continuation, joining the words on either side.
      if (command[i + 1] === '\n' || command[i + 1] === '\r') return deny('multi-line commands are not allowed');
      i++; // skip the escaped character
      continue;
    }

    if (ch === '\n' || ch === '\r') return deny('multi-line commands are not allowed');

    if (state === 'double') {
      // Inside double quotes, `$` and backtick STILL expand; `| ; & > <` are literal (fine).
      if (ch === '"') state = 'none';
      else if (ch === '$') return deny('variable or command expansion (`$`) is not allowed');
      else if (ch === '`') return deny('command substitution (backtick) is not allowed');
      continue;
    }

    // none state.
    if (ch === "'") {
      state = 'single';
      continue;
    }
    if (ch === '"') {
      state = 'double';
      continue;
    }
    if (ch === '$') return deny('variable or command expansion (`$`) is not allowed');
    if (ch === '`') return deny('command substitution (backtick) is not allowed');
    if (ch === '>') return deny('redirection (`>`) is not allowed');
    if (ch === '<') {
      // `<(` is process substitution; a bare `<` is input redirection. Both banned.
      if (command[i + 1] === '(') return deny('process substitution (`<(`) is not allowed');
      return deny('redirection (`<`) is not allowed');
    }
    if (ch === '&') {
      // `&&` is a command separator (handled by segmentation); a lone `&` backgrounds the command.
      if (command[i + 1] === '&') {
        i++; // consume the second `&`
        continue;
      }
      return deny('background execution (`&`) is not allowed');
    }
    // Unquoted braces are BRACE EXPANSION, which bash performs BEFORE word splitting and before the
    // classifier's per-token flag gate ever runs: `sort {-o,/tmp/pwn} in` reaches the shell as
    // `sort -o /tmp/pwn in` (a file write), while the classifier sees the single inert token
    // `{-o,/tmp/pwn}`. `find . -delet{e,e}` → `-delete -delete`; `tail -{f,}` → follow-mode hang. The
    // static token analysis cannot model the post-expansion argv, so ban unquoted `{`/`}` structurally
    // (they are literal inside quotes, so quoted braces are unaffected). Mirrors the PowerShell scan.
    if (ch === '{' || ch === '}') return deny('brace expansion (`{`/`}`) is not allowed');
    // `>(` is caught by the `>` case above; nothing else is structural in the none state.
  }

  if (state !== 'none') return deny('an unbalanced quote is not allowed');
  return null;
}

// ---------------------------------------------------------------------------
// Stage 2 — segmentation on unquoted && || | ; (quote/backslash aware).
// ---------------------------------------------------------------------------

/**
 * Split the (already structurally validated) command into segments on unquoted `&&`, `||`, `|`, `;`.
 * The scan in stage 1 guarantees quotes are balanced and no banned metachars remain, so this pass only
 * needs quote/backslash tracking to avoid splitting on a separator that sits inside quotes.
 * Each segment carries the separator that ended it; the last carries none.
 */
function segment(command: string): Array<{ text: string; endedBy?: ';' | '&&' | '||' | '|' }> {
  const segments: Array<{ text: string; endedBy?: ';' | '&&' | '||' | '|' }> = [];
  let current = '';
  let state: ScanState = 'none';
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];

    if (state === 'single') {
      current += ch;
      if (ch === "'") state = 'none';
      continue;
    }

    if (ch === '\\') {
      current += ch;
      if (i + 1 < command.length) {
        current += command[i + 1] ?? '';
        i++;
      }
      continue;
    }

    if (state === 'double') {
      current += ch;
      if (ch === '"') state = 'none';
      continue;
    }

    // none state.
    if (ch === "'") {
      state = 'single';
      current += ch;
      continue;
    }
    if (ch === '"') {
      state = 'double';
      current += ch;
      continue;
    }
    if (ch === ';') {
      segments.push({ text: current, endedBy: ';' });
      current = '';
      continue;
    }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      segments.push({ text: current, endedBy: ch === '&' ? '&&' : '||' });
      current = '';
      i++; // consume the second char
      continue;
    }
    if (ch === '|') {
      segments.push({ text: current, endedBy: '|' });
      current = '';
      continue;
    }
    current += ch;
  }
  segments.push({ text: current });
  return segments;
}

// ---------------------------------------------------------------------------
// Stage 3 — tokenize a segment on unquoted whitespace (quote/backslash aware).
// ---------------------------------------------------------------------------

/** The characters a backslash escapes inside bash double quotes; before any other the backslash stays. */
const BASH_DOUBLE_QUOTE_ESCAPABLE = '$`"\\\n';

/**
 * Tokenize a segment on unquoted whitespace and remove quoting so the table lookup and flag matching see
 * the argument values the shell hands the program. Stage 1 has already guaranteed the segment is
 * structurally clean, so this pass is unquoting, not re-validation.
 *
 * bash: an unquoted `\x` is `x`; inside double quotes `\` escapes only `$`, backtick, `"`, `\` and a line
 * break and is otherwise kept; single quotes are literal. PowerShell: `\` is an ordinary character, and a
 * doubled quote inside a string of the same quote (`''` in `'…'`, `""` in `"…"`) is one literal quote, and a word
 * that starts with a quote ends at its closing quote, so `'x'y` is two arguments.
 */
export function tokenize(segment: string, dialect: ShellKind): string[] {
  const tokens: string[] = [];
  let current = '';
  let started = false; // distinguishes an empty-string token ('' ) from no token yet
  let quotedWord = false;
  let state: ScanState = 'none';
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i] as string;

    if (state !== 'none') {
      const quote = state === 'single' ? "'" : '"';
      if (ch === quote) {
        if (dialect === 'powershell' && segment[i + 1] === quote) {
          current += quote;
          i++;
        } else {
          state = 'none';
          if (quotedWord) {
            tokens.push(current);
            current = '';
            started = false;
            quotedWord = false;
          }
        }
        continue;
      }
      if (ch === '\\' && state === 'double' && dialect === 'bash' && i + 1 < segment.length) {
        const next = segment[i + 1] as string;
        if (BASH_DOUBLE_QUOTE_ESCAPABLE.includes(next)) {
          if (next !== '\n') current += next;
          i++;
          continue;
        }
      }
      current += ch;
      continue;
    }

    if (ch === '\\' && dialect === 'bash') {
      if (i + 1 < segment.length) {
        const next = segment[i + 1] as string;
        if (next !== '\n') {
          current += next;
          started = true;
        }
        i++;
      }
      continue;
    }

    // none state.
    if (ch === ' ' || ch === '\t') {
      if (started) {
        tokens.push(current);
        current = '';
        started = false;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      state = ch === "'" ? 'single' : 'double';
      quotedWord = dialect === 'powershell' && !started;
      started = true;
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) tokens.push(current);
  return tokens;
}

/**
 * Detect whether a segment's FIRST token was written with any quoting or escaping. A bare command name
 * never is, so quoting the command (`'cat' f`, `c\at f`) is a smuggling signal and is denied. We check
 * the raw leading run rather than trusting the unquoted token value.
 */
function firstTokenIsQuoted(segment: string): boolean {
  const trimmed = segment.replace(/^[ \t]+/, '');
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === ' ' || ch === '\t') break;
    if (ch === "'" || ch === '"' || ch === '\\') return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Flag helpers.
// ---------------------------------------------------------------------------

/**
 * Match a banned flag token, its `flag=`-joined form, OR an unambiguous long-option PREFIX abbreviation.
 * GNU getopt_long and git's parse-options both accept the shortest unambiguous prefix of a long option:
 * `sort --out=/tmp/pwn` ≡ `--output`, `git log --outp` ≡ `--output`, `sort --compress-prog=evil` ≡
 * `--compress-program`. Exact-token matching alone lets these smuggle a write/exec flag past the gate.
 *
 * We cannot know each tool's full option set here to prove a prefix is truly unambiguous, so — per the
 * fail-closed policy — we treat ANY token that is a `--`-prefix of a banned long flag as banned. This may
 * over-block an abbreviation that also prefixes a SAFE option (e.g. a hypothetical `--out-format` when
 * `--output` is banned), which is acceptable: the model gets a naming reason and can spell the flag in
 * full. Short flags (`-o`) have no abbreviation and are handled exactly / by the cluster scan.
 */
function matchesBannedFlag(token: string, bannedFlags: readonly string[]): boolean {
  // Split off an `=value` suffix so `--out=/tmp/pwn` is matched on its `--out` flag part.
  const eq = token.indexOf('=');
  const flagPart = eq === -1 ? token : token.slice(0, eq);
  for (const flag of bannedFlags) {
    if (token === flag) return true;
    if (token.startsWith(flag + '=')) return true;
    // Long-option prefix abbreviation: `--out` for `--output`. Require a `--` long flag and a flagPart
    // that is a proper, non-empty `--`-prefix of it (length > 2 excludes a bare `--`).
    if (flag.startsWith('--') && flagPart.length > 2 && flag.startsWith(flagPart)) return true;
  }
  return false;
}

/**
 * A single-dash cluster is a token like `-zo` (NOT `--long`). Return true when it bans a short letter.
 * GNU getopt treats an attached value as part of the same token: `-ofile` ≡ `-o file`, so we must inspect
 * the option letters that PRECEDE any attached value, not require the whole token to be letters. We walk
 * from the first letter and stop at the first non-letter (the attached value / count boundary) — that
 * still catches `-zo`, `-nf`, and the smuggled `-oevil.txt` / `-o1` / `-f5` / `-s0`, while `tail -c-5 f`
 * stays allowed (`c` ok, `-` ends the option run). Fail-closed: any banned option letter seen → DENY.
 */
function clusterBansLetter(token: string, bannedShortLetters: readonly string[]): boolean {
  if (!token.startsWith('-') || token.startsWith('--') || token.length < 2) return false;
  for (const ch of token.slice(1)) {
    if (!/[A-Za-z]/.test(ch)) break; // reached the attached value; option letters end here
    if (bannedShortLetters.includes(ch)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Stage 4 — per-command rule evaluation.
// ---------------------------------------------------------------------------

/**
 * Readers that treat a SECOND positional operand as an output file to WRITE (`uniq in out`,
 * `xxd in out`). The count is naive — a DETACHED flag value (`xxd -l 64 f`) also counts, so that form
 * over-blocks. Deliberate: distinguishing it needs a per-flag arity table, and a wrong arity there is an
 * UNDER-block. The model can attach the value (`xxd -l64 f`).
 */
const SECOND_POSITIONAL_WRITES: ReadonlySet<string> = new Set(['uniq', 'xxd']);

/**
 * Is this token an OPERAND rather than an option? A bare `-` means STDIN and is a positional, not a
 * flag: `echo x | uniq - /tmp/pwn` is a two-operand invocation that WRITES `/tmp/pwn` with
 * attacker-chosen bytes (`xxd -r -p - out.bin` is the binary variant). A naive `!startsWith('-')` test
 * counts `-` as a flag, drops the operand count to one, and lets the write through.
 */
function isPositionalOperand(token: string): boolean {
  return token === '-' || !token.startsWith('-');
}

function evalFlagGated(
  command: string,
  args: readonly string[],
  bannedFlags: readonly string[],
  bannedShortLetters: readonly string[] | undefined,
): ReadOnlyVerdict {
  for (const arg of args) {
    if (matchesBannedFlag(arg, bannedFlags)) {
      return deny(`\`${command}\` with \`${arg}\` is not allowed because it can write or execute`);
    }
    if (bannedShortLetters && clusterBansLetter(arg, bannedShortLetters)) {
      return deny(`\`${command}\` with \`${arg}\` is not allowed because it can write or execute`);
    }
  }

  // A second positional operand is the OUTPUT file for these readers (`uniq in out`, `xxd in out`).
  if (SECOND_POSITIONAL_WRITES.has(command)) {
    const positionals = args.filter(isPositionalOperand);
    if (positionals.length >= 2) {
      return deny(`\`${command}\` with a second file operand is not allowed because it writes output`);
    }
  }

  return ALLOW;
}

/**
 * `date` as a reader: no `-s`/`--set`, and only `+FORMAT` operands, since GNU and BSD date set the clock to any other operand
 * (`date 0101000025`). The value after `-d`, `-f`, `-r`, `-v` or `-z` (GNU and BSD) is skipped.
 */
function evalDate(args: readonly string[]): ReadOnlyVerdict {
  const flags = evalFlagGated('date', args, ['--set'], ['s']);
  if (!flags.readOnly) return flags;
  let options = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (options && arg === '--') options = false;
    else if (options && arg.startsWith('-') && arg !== '-') {
      if (/^-[uRjn]*[dfrvz]$/.test(arg) || /^--(?:date|file|reference)$/.test(arg)) i++;
    } else if (!arg.startsWith('+')) {
      return deny(`\`date\` with the operand \`${arg}\` is not allowed because it sets the clock; format with \`date +FORMAT\``);
    }
  }
  return ALLOW;
}

function evalExactArgs(command: string, args: readonly string[], allowed: readonly (readonly string[])[]): ReadOnlyVerdict {
  for (const combo of allowed) {
    if (combo.length === args.length && combo.every((a, idx) => a === args[idx])) {
      return ALLOW;
    }
  }
  return deny(`\`${command}\` is only allowed as a version probe (e.g. \`${command} --version\`)`);
}

// ---------------------------------------------------------------------------
// git subcommand walker.
// ---------------------------------------------------------------------------

/** git subcommands whose flags/args are otherwise unrestricted (pure history/state readers). */
const GIT_OPEN_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'status',
  'log',
  'diff',
  'show',
  'blame',
  'shortlog',
  'describe',
  'rev-parse',
  'ls-files',
  'ls-tree',
]);

/** Flags every git subcommand bans (they write a file). */
const GIT_OUTPUT_FLAGS: readonly string[] = ['--output', '--output-directory'];

function gitOutputBanned(args: readonly string[]): ReadOnlyVerdict | null {
  for (const arg of args) {
    if (matchesBannedFlag(arg, GIT_OUTPUT_FLAGS)) {
      return deny('`git` with `--output` is not allowed because it writes a file');
    }
  }
  return null;
}

/**
 * Walk a `git` invocation. Pre-subcommand options are banned except `--no-pager`/`-P` (and a lone
 * `--version`); each read-only subcommand has its own narrow rules. Every disputed case denies.
 */
function evalGit(args: readonly string[]): ReadOnlyVerdict {
  let idx = 0;

  // Pre-subcommand options: only `--no-pager` / `-P` are allowed; a lone `--version` is the whole command.
  while (idx < args.length && (args[idx] as string).startsWith('-')) {
    const opt = args[idx] as string;
    if (opt === '--version') {
      return args.length === idx + 1
        ? ALLOW
        : deny('`git --version` does not take additional arguments');
    }
    if (opt === '--no-pager' || opt === '-P') {
      idx++;
      continue;
    }
    return deny(`\`git ${opt}\` is not an allowed pre-subcommand option`);
  }

  if (idx >= args.length) {
    return deny('`git` requires a read-only subcommand (e.g. `git status`, `git log`)');
  }

  const sub = args[idx] as string;
  const rest = args.slice(idx + 1);

  const outputBan = gitOutputBanned(rest);
  if (outputBan) return outputBan;

  if (GIT_OPEN_SUBCOMMANDS.has(sub)) {
    return ALLOW;
  }

  switch (sub) {
    case 'grep': {
      // git grep can open a pager to run a program via -O/--open-files-in-pager. `-O` takes an OPTIONAL
      // attached argument (`-Onotepad` runs notepad), so ban the whole `-O…` prefix, not just the bare
      // `-O` token. The long form is prefix-abbreviatable, handled by matchesBannedFlag.
      for (const arg of rest) {
        if (arg.startsWith('-O') || matchesBannedFlag(arg, ['--open-files-in-pager'])) {
          return deny('`git grep -O` / `--open-files-in-pager` is not allowed because it launches a pager program');
        }
      }
      return ALLOW;
    }

    case 'branch': {
      // Read-only branch listing ONLY. Any flag outside the list-mode set creates/deletes/renames.
      const allowedFlags = new Set(['-a', '-r', '-v', '-vv', '--list', '--show-current', '--contains', '--merged', '--no-merged']);
      const listModeFlags = new Set(['--list', '--contains', '--merged', '--no-merged']);
      let hasListMode = false;
      const positionals: string[] = [];
      for (const arg of rest) {
        if (arg.startsWith('-')) {
          if (!allowedFlags.has(arg)) {
            return deny(`\`git branch ${arg}\` is not a read-only branch operation`);
          }
          if (listModeFlags.has(arg)) hasListMode = true;
        } else {
          positionals.push(arg);
        }
      }
      // A bare positional (`git branch new-feature`) CREATES a branch. Only allow positionals as the
      // argument to a list-mode flag (`git branch --contains <commit>`).
      if (positionals.length > 0 && !hasListMode) {
        return deny('`git branch <name>` creates a branch and is not read-only');
      }
      return ALLOW;
    }

    case 'tag': {
      // Read-only tag listing ONLY. `git tag <name>` creates a tag.
      const listModeFlags = new Set(['-l', '--list']);
      let hasListMode = false;
      const positionals: string[] = [];
      for (const arg of rest) {
        if (arg.startsWith('-')) {
          if (arg === '-l' || arg === '--list' || arg.startsWith('-n')) {
            if (listModeFlags.has(arg)) hasListMode = true;
            continue;
          }
          return deny(`\`git tag ${arg}\` is not a read-only tag operation`);
        }
        positionals.push(arg);
      }
      if (positionals.length > 0 && !hasListMode) {
        return deny('`git tag <name>` creates a tag and is not read-only');
      }
      return ALLOW;
    }

    case 'remote': {
      // bare `git remote`, `git remote -v`, or `git remote get-url <name>` ONLY. `remote show` = network.
      if (rest.length === 0) return ALLOW;
      if (rest.length === 1 && rest[0] === '-v') return ALLOW;
      if (rest.length === 2 && rest[0] === 'get-url') return ALLOW;
      return deny('`git remote` is only allowed as bare, `-v`, or `get-url <name>`');
    }

    case 'stash': {
      // Only `git stash list` / `git stash show ...` read; every other stash form writes.
      if (rest.length >= 1 && (rest[0] === 'list' || rest[0] === 'show')) return ALLOW;
      return deny('`git stash` is only allowed as `list` or `show`');
    }

    case 'reflog': {
      // bare `git reflog` or `git reflog show ...` read; `delete`/`expire` write.
      if (rest.length === 0) return ALLOW;
      if (rest[0] === 'show') return ALLOW;
      return deny('`git reflog` is only allowed as bare or `show`');
    }

    case 'config': {
      // Read-only config ONLY: `--list`/`-l`, or a `--get*` query. `git config a b` writes a value.
      if (rest.length === 0) {
        return deny('`git config` without a read-only flag can write configuration');
      }
      if (rest[0] === '--list' || rest[0] === '-l') return ALLOW;
      if (rest[0] === '--get' || rest[0] === '--get-all' || rest[0] === '--get-regexp') return ALLOW;
      return deny('`git config` is only allowed as `--list`/`-l` or `--get`/`--get-all`/`--get-regexp`');
    }

    case 'worktree': {
      if (rest.length === 1 && rest[0] === 'list') return ALLOW;
      return deny('`git worktree` is only allowed as `list`');
    }

    default:
      return deny(`\`git ${sub}\` is not a recognized read-only git subcommand`);
  }
}

// ---------------------------------------------------------------------------
// sed print-only walker.
// ---------------------------------------------------------------------------

/** Long options that change only how sed reads and matches; exact spellings only, so an abbreviation fails closed. */
const SED_ALLOWED_LONG: ReadonlySet<string> = new Set(['--regexp-extended', '--separate', '--null-data', '--unbuffered', '--posix', '--sandbox']);
const SED_QUIET_LONG: ReadonlySet<string> = new Set(['--quiet', '--silent']);
/** `-n` plus the short forms of `SED_ALLOWED_LONG`; none takes a value, so a cluster's every letter is an option. */
const SED_ALLOWED_SHORT = 'nErsuz';

/**
 * `sed` as a reader: `-n` (or `--quiet`/`--silent`), only the options above, and exactly one script argument whose commands
 * are all `p`. Options may follow operands, as getopt permutes them, until `--`.
 */
function evalSedPrint(args: readonly string[]): ReadOnlyVerdict {
  const inPlace = (arg: string): ReadOnlyVerdict => deny(`\`sed\` with \`${arg}\` is not allowed because it edits files in place`);
  const scriptOption = (arg: string): ReadOnlyVerdict => deny(`\`sed\` with \`${arg}\` is not allowed; give exactly one script argument, with no \`-e\` or \`-f\``);
  let quiet = false;
  let script: string | undefined;
  let optionsEnded = false;
  for (const arg of args) {
    if (optionsEnded || arg === '-' || !arg.startsWith('-')) {
      script ??= arg;
      continue;
    }
    if (arg === '--') {
      optionsEnded = true;
      continue;
    }
    if (arg.startsWith('--')) {
      const name = arg.split('=', 1)[0]!;
      if (SED_QUIET_LONG.has(arg)) quiet = true;
      else if (SED_ALLOWED_LONG.has(arg)) continue;
      else if (name.length > 2 && '--in-place'.startsWith(name)) return inPlace(arg);
      else if (name.length > 2 && ('--expression'.startsWith(name) || '--file'.startsWith(name))) return scriptOption(arg);
      else return deny(`\`sed\` option \`${name}\` is not allowed`);
      continue;
    }
    for (const letter of arg.slice(1)) {
      if (letter === 'i') return inPlace(arg);
      if (letter === 'e' || letter === 'f') return scriptOption(arg);
      if (!SED_ALLOWED_SHORT.includes(letter)) return deny(`\`sed\` option \`-${letter}\` is not allowed`);
      if (letter === 'n') quiet = true;
    }
  }
  if (!quiet) return deny("`sed` without `-n` is not allowed; read lines with `sed -n '<address>p' <file>`");
  if (script === undefined) return deny('`sed` needs a script');
  return sedScriptVerdict(script);
}

/**
 * The print-only script grammar: `cmd (';' cmd)*`, `cmd := addr? 'p'`, `addr := line (',' (line | '+' N))?`,
 * `line := N | '$' | N '~' N | '/' re '/' 'I'?`, where `re` holds no unescaped `/` and no line break, which is where GNU sed's
 * own scan ends a regex. Blanks may stand around a command.
 */
function sedScriptVerdict(script: string): ReadOnlyVerdict {
  let i = 0;
  const shown = (ch: string): string => (ch === '\n' ? '\\n' : ch);
  const blanks = (): void => {
    while (script[i] === ' ' || script[i] === '\t') i++;
  };
  const number = (): boolean => {
    const start = i;
    while (/[0-9]/.test(script[i] ?? '')) i++;
    return i > start;
  };
  const badAddress = (): ReadOnlyVerdict => {
    const at = script[i] === undefined ? 'the end of the script' : `\`${shown(script[i]!)}\``;
    return deny(`a \`sed\` address must be a line number, \`$\`, \`N~N\`, /regex/ or \`+N\`, not ${at}`);
  };
  const line = (): ReadOnlyVerdict | null => {
    if (script[i] === '$') {
      i++;
      return null;
    }
    if (script[i] === '/') {
      for (i++; i < script.length && script[i] !== '/'; i++) {
        if (script[i] === '\\') i++;
        if (script[i] === '\n') return deny('a `sed` address /regex/ with a line break is not allowed');
      }
      if (i >= script.length) return deny('a `sed` address /regex/ is not closed');
      i++;
      if (script[i] === 'I') i++;
      return null;
    }
    if (!number()) return badAddress();
    if (script[i] === '~') {
      i++;
      if (!number()) return badAddress();
    }
    return null;
  };
  for (;;) {
    blanks();
    if (script[i] !== undefined && /[0-9$/]/.test(script[i]!)) {
      const first = line();
      if (first) return first;
      if (script[i] === ',') {
        i++;
        if (script[i] === '+') {
          i++;
          if (!number()) return badAddress();
        } else {
          const second = line();
          if (second) return second;
        }
      }
      blanks();
    }
    const command = script[i];
    if (command === undefined) return deny('a `sed` script command is missing; only `p` is allowed');
    if (command !== 'p') {
      return deny(`\`sed\` script command \`${shown(command)}\` is not allowed; only \`p\` after a line number, \`$\`, \`N~N\` or /regex/ address is`);
    }
    i++;
    blanks();
    if (i >= script.length) return ALLOW;
    if (script[i] !== ';') return deny(`\`sed\` script text \`${shown(script[i]!)}\` after \`p\` is not allowed; separate commands with \`;\``);
    i++;
  }
}

// ---------------------------------------------------------------------------
// Path screens: wildcards, network paths, environment files and procfs walks.
// ---------------------------------------------------------------------------

/**
 * The first word of a bash segment holding an unquoted `*`, `?` or `[`, as written, and that character. bash replaces such a
 * word with the file names it matches before the program starts, so the classifier cannot know the argv (a file named
 * `-n` becomes an option of `ls *`).
 */
function unquotedWildcard(segment: string): { word: string; char: string } | undefined {
  let state: ScanState = 'none';
  let wordStart = 0;
  let found: string | undefined;
  let i = 0;
  for (; i < segment.length; i++) {
    const ch = segment[i]!;
    if (state === 'single') {
      if (ch === "'") state = 'none';
      continue;
    }
    if (ch === '\\') {
      i++;
      continue;
    }
    if (state === 'double') {
      if (ch === '"') state = 'none';
      continue;
    }
    if (ch === "'") state = 'single';
    else if (ch === '"') state = 'double';
    else if (ch === ' ' || ch === '\t') {
      if (found !== undefined) break;
      wordStart = i + 1;
    } else if (found === undefined && (ch === '*' || ch === '?' || ch === '[')) found = ch;
  }
  return found === undefined ? undefined : { word: segment.slice(wordStart, i), char: found };
}

/**
 * The parts of an argument a program may open as a path: the word, the text after each `=`, a single-dash word's attached
 * value, and the file after a leading `@` (a response file, as binutils reads it).
 */
function pathParts(word: string): string[] {
  const parts = [word];
  if (word.startsWith('@')) parts.push(word.slice(1));
  for (let i = word.indexOf('='); i >= 0; i = word.indexOf('=', i + 1)) parts.push(word.slice(i + 1));
  const letters = /^-[A-Za-z0-9]+/.exec(word);
  if (letters && !word.startsWith('--')) {
    parts.push(word.slice(letters[0].length));
    // the cluster's last letter starts an attached drive path (`-fZ:\x`)
    if (word[letters[0].length] === ':') parts.push(word.slice(letters[0].length - 1));
  }
  return parts.filter((part) => part !== '');
}

/** A path's segments; Windows, MSYS2 and PowerShell all read `\` as a separator too. */
function segmentsOf(part: string): string[] {
  return part.split(/[\\/]/);
}

/** Whether a path segment names `name` (ignoring case), or, as a PowerShell wildcard pattern, may match it. */
function segmentNames(segment: string, name: string, wildcards: boolean): boolean {
  return wildcards ? psPathSegment(segment)(name) : segment.toLowerCase() === name;
}

/**
 * Screen each argument for a network or device path (`leavesLocalDrives`): opening `\\host\share` sends the user's NTLM hash
 * to `host`. PowerShell also binds each element of a comma list as a path and reads a `FileSystem::` provider-qualified one.
 * msys: the program is one of Git Bash's, which reads `/proc/sys` as the Windows object namespace (`namesObjectNamespace`).
 */
function networkPathRefusal(args: readonly string[], context: ShellCheckContext, dialect: ShellKind, msys: boolean, cwdMoved: boolean): ReadOnlyVerdict | null {
  for (const arg of args) {
    for (const part of argumentPaths(arg, dialect)) {
      if (leavesLocalDrives(part, context.allowedNetworkHosts) || (msys && namesObjectNamespace(part, cwdMoved))) {
        return deny(`a network or device path (\`${arg}\`) is not allowed: opening it can send your Windows credentials to another computer`);
      }
    }
  }
  return null;
}

/** The segments of part other than empty and `.` ones, which name no folder. */
function namedSegments(part: string): string[] {
  return segmentsOf(part).filter((segment) => segment !== '' && segment !== '.');
}

// A process's links in Cygwin's procfs, which lead anywhere: its root (`/`, every drive), working folder, program and open files.
const PROCESS_LINKS = /^(?:root|cwd|exe|fd|map_files)$/i;

/**
 * Whether Cygwin may read part in `/proc/sys`, the Windows object namespace, where `/proc/sys/Device/Mup/<host>` and
 * `/proc/sys/DosDevices/Z:` open a share or drive like any device path, or through a process's link (`/proc/<pid>/root/z/x`,
 * `/proc/<pid>/cwd`): a `sys` folder below `proc`, a process link two below `proc`, or either below `..` in a path that is
 * absolute or read after a `cd` left the working folder (`/proc/self/../sys`, `/dev/fd/../root`).
 */
function namesObjectNamespace(part: string, cwdMoved: boolean): boolean {
  const named = namedSegments(part);
  const anywhere = segmentsOf(part)[0] === '' || cwdMoved;
  const climbed = (i: number): boolean => anywhere && (named[i - 1] === '..' || named[i - 2] === '..');
  return named.some((segment, i) =>
    (segment.toLowerCase() === 'sys' && (named[i - 1]?.toLowerCase() === 'proc' || (anywhere && named[i - 1] === '..'))) ||
    (PROCESS_LINKS.test(segment) && (named[i - 2]?.toLowerCase() === 'proc' || climbed(i))));
}

const EVERY_DRIVE: readonly string[] = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
// The mount tables Cygwin builds from every drive, each drive root asked first: `/proc/mounts`, `/proc/<pid>/mountinfo`, `/etc/mtab`.
const MOUNT_TABLES: ReadonlySet<string> = new Set(['mounts', 'mountinfo', 'mtab']);

/**
 * The drive letters an argument part may open: `Z:\x`, drive-relative `Z:x` and `Z:`, and for a Git Bash program (msys) also
 * `/z/x`, `/cygdrive/z` and `/proc/cygdrive/z`, a letter below `..` (`/c/x/../../z`), and the first segment of a relative path
 * after a `cd` left the working folder (`cd / && cat z/x`); every letter for a path naming the list of drives (`/cygdrive`)
 * or a mount table, which Cygwin builds by asking each drive.
 */
function partDrives(part: string, msys: boolean, cwdMoved: boolean): readonly string[] {
  const drive = /^([a-z]):/i.exec(part);
  if (drive) return [drive[1]!.toUpperCase()];
  if (!msys) return [];
  const named = namedSegments(part);
  const last = named.at(-1)?.toLowerCase();
  if (last !== undefined && (last === 'cygdrive' || MOUNT_TABLES.has(last))) return EVERY_DRIVE;
  const underRoot = segmentsOf(part)[0] === '' || cwdMoved;
  return named
    .filter((segment, i) => /^[a-z]$/i.test(segment) && (i === 0 ? underRoot : named[i - 1] === '..' || named[i - 1]!.toLowerCase() === 'cygdrive'))
    .map((letter) => letter.toUpperCase());
}

/** What the arguments of a command open that only the machine can place: drive letters (`partDrives`) and the home. */
interface Places {
  readonly drives: Set<string>;
  home: boolean;
}

// `~` alone or before a separator, which every shell and Git Bash program reads as the home folder.
const HOME_PATH = /^~(?:[\\/]|$)/;

/**
 * Adds to places what cmd's arguments open: their drives and home (`partDrives`, `HOME_PATH`), `cd` with no folder going
 * home, every drive for `df` and for a `find` that reads a file system's type (`-fstype`, a `%F` directive), which list
 * every mount, each drive root asked first.
 */
function addPlaces(places: Places, cmd: string, args: readonly string[], dialect: ShellKind, msys: boolean, cwdMoved: boolean): void {
  const drives = [
    ...args.flatMap((arg) => argumentPaths(arg, dialect)).flatMap((part) => partDrives(part, msys, cwdMoved)),
    ...(cmd === 'df' || (cmd === 'find' && args.some((arg) => arg === '-fstype' || /%[-+ #0-9.]*F/.test(arg))) ? EVERY_DRIVE : []),
  ];
  for (const drive of drives) places.drives.add(drive);
  places.home ||= (cmd === 'cd' && operands(args).length === 0) || args.flatMap((arg) => argumentPaths(arg, dialect)).some((part) => HOME_PATH.test(part));
}

/** The verdict proving a command that opens places, with the names PowerShell looks up for it. */
function proven(commandNames: readonly string[], places: Places): ReadOnlyVerdict {
  return { readOnly: true, commandNames, drives: [...places.drives].sort(), home: places.home };
}

const PS_FILESYSTEM_PROVIDER = /^(?:microsoft\.powershell\.core\\)?filesystem::/i;

/** The paths an argument may name (`pathParts`); under PowerShell, of each comma element, which a cmdlet binds as its own path, with a `FileSystem::` prefix dropped. */
function argumentPaths(arg: string, dialect: ShellKind): string[] {
  const elements = dialect === 'powershell' ? arg.split(',').map((element) => element.replace(PS_FILESYSTEM_PROVIDER, '')) : [arg];
  return elements.flatMap(pathParts);
}

/**
 * Environments are private (`/proc/<pid>/environ` is mode 0400) and Damocles refuses environment dumps, so no argument part
 * may end in a segment named `environ`. That holds whatever the working folder and whatever links the path crosses
 * (`proc/self/environ` after `cd /`, `/dev/fd/../environ`). A cmdlet's wildcard (`/proc/self/envir*`) counts where it can
 * reach procfs: in an absolute path, one with `..`, or after a `cd` that left the working folder (`walkRootRisk`).
 * Process listings stay proven: command lines are public (`/proc/<pid>/cmdline` is 0444; CWE-214 makes a secret there its program's bug).
 */
function environRefusal(args: readonly string[], dialect: ShellKind, wildcards: boolean, cwdMoved: boolean): ReadOnlyVerdict | null {
  for (const arg of args) {
    for (const part of argumentPaths(arg, dialect)) {
      const segments = segmentsOf(part);
      const reachesProcfs = cwdMoved || segments[0] === '' || segments.includes('..');
      if (segmentNames(segments.at(-1)!, 'environ', wildcards && reachesProcfs)) {
        return deny(`reading a file named \`environ\` (\`${arg}\`) is not allowed: \`/proc/<pid>/environ\` holds a process's environment secrets`);
      }
    }
  }
  return null;
}

const PS_REGISTRY_PROVIDER = /^(?:microsoft\.powershell\.core\\)?registry::/i;
// Cygwin's registry folders, as MSYS2 programs in Git Bash read them.
const PROCFS_REGISTRY = /^registry(?:32|64)?$/i;

/**
 * The subkeys below a user's hive that a path names, from the top: `HKCU:\Environment`, `Registry::HKEY_CURRENT_USER\Environment`,
 * `Registry::HKEY_USERS\<sid>\Environment` and `/proc/registry/HKEY_CURRENT_USER/Environment` all give `['Environment']`; a
 * hive, `Registry::`, `HKEY_USERS` or one of its users gives `[]`, and so does such a path holding `..`, which the registry
 * provider and Cygwin both resolve (`HKCU:\Software\..\Environment`). Undefined for any other path.
 * A `registry` segment is Cygwin's registry folder when `proc` comes before it, or when the path may climb or start
 * elsewhere than the working folder: it holds `..` (`/proc/self/../registry`), or is relative after `cd` left the working folder.
 */
function userHiveSubkeys(part: string, wildcards: boolean, cwdMoved: boolean): string[] | undefined {
  const provider = PS_REGISTRY_PROVIDER.exec(part);
  const written = segmentsOf(provider ? part.slice(provider[0].length) : part);
  const segments = written.filter((segment) => segment !== '' && segment !== '.');
  const climbs = segments.includes('..');
  let hive: string;
  let below: string[];
  const drive = provider ? null : /^(hkcu|hku):(.*)$/i.exec(segments[0] ?? '');
  if (provider || drive === null) {
    const registryFolder = (segment: string, i: number): boolean =>
      PROCFS_REGISTRY.test(segment) && (segments[i - 1]?.toLowerCase() === 'proc' || climbs || (cwdMoved && written[0] !== ''));
    const start = provider ? 0 : segments.findIndex(registryFolder) + 1;
    if (!provider && start === 0) return undefined;
    if (start === segments.length) return [];
    hive = segments[start]!;
    below = segments.slice(start + 1);
  } else {
    hive = drive[1]!;
    // `HKCU:Environment` is relative to the drive's location, its root in a fresh session.
    below = [...(drive[2] && drive[2] !== '.' ? [drive[2]] : []), ...segments.slice(1)];
  }
  const cu = segmentNames(hive, 'hkey_current_user', wildcards) || segmentNames(hive, 'hkcu', wildcards);
  const users = segmentNames(hive, 'hkey_users', wildcards) || segmentNames(hive, 'hku', wildcards);
  if (!cu && !users && !(provider && climbs)) return undefined;
  if (climbs || below.includes('..')) return [];
  return cu ? below : below.slice(1);
}

/**
 * A user's saved environment variables are as private as a process's (`HKCU\Environment`, `HKCU\Volatile Environment` and
 * their `HKEY_USERS\<sid>` forms are readable only by the user, SYSTEM and administrators), so no argument may name those
 * keys, a value under them, or a key above them that a listing or walk would show them from. The system-wide
 * `HKLM\...\Session Manager\Environment`, which every user can read, and every other key stay readable.
 */
function registryEnvironmentRefusal(args: readonly string[], dialect: ShellKind, wildcards: boolean, cwdMoved: boolean): ReadOnlyVerdict | null {
  for (const arg of args) {
    for (const part of argumentPaths(arg, dialect)) {
      const subkeys = userHiveSubkeys(part, wildcards, cwdMoved);
      if (subkeys === undefined) continue;
      const key = subkeys[0];
      if (key === undefined || segmentNames(key, 'environment', wildcards) || segmentNames(key, 'volatile environment', wildcards)) {
        return deny(`reading \`${arg}\` is not allowed: a user's \`Environment\` and \`Volatile Environment\` registry keys hold their saved environment secrets`);
      }
    }
  }
  return null;
}

/**
 * Why a folder a command walks may reach `/proc/<pid>/environ`, else undefined. The session's working folder is never `/`
 * nor inside procfs, so a walk reaches it only by climbing with `..` (`/dev/fd/..` is `/proc/self`), from wherever an
 * earlier `cd` moved, or from an absolute path that is the root or holds a `proc` segment.
 */
function walkRootRisk(root: string, cwdMoved: boolean, wildcards: boolean): string | undefined {
  const segments = segmentsOf(root);
  if (segments.includes('..')) return 'a path with `..`';
  if (segments[0] !== '') return cwdMoved ? 'a relative path after `cd` left the working folder' : undefined;
  if (segments.some((segment) => segmentNames(segment, 'proc', wildcards))) return 'a `proc` folder';
  if (segments.every((segment) => segment === '' || segment === '.')) return 'the root folder';
  return undefined;
}

/** Judges every path any argument names (`argumentPaths`), since an option's value can name a folder too (`--from-file=DIR`). */
function walkRefusal(subject: string, args: readonly string[], dialect: ShellKind, cwdMoved: boolean, wildcards: boolean): ReadOnlyVerdict | null {
  // No operand walks the working folder.
  const roots = [...args.flatMap((arg) => argumentPaths(arg, dialect)), ...(operands(args).length === 0 ? ['.'] : [])];
  for (const root of roots) {
    const risk = walkRootRisk(root, cwdMoved, wildcards);
    if (risk) {
      return deny(`${subject} over ${risk} (\`${root}\`) is not allowed: it can reach \`/proc/<pid>/environ\`, which holds environment secrets; name a folder below the working folder`);
    }
  }
  return null;
}

/**
 * Whether a bash-table program may read the files of a folder and print them: rg, grep recursing, diff (two folders compare
 * their same-named files), and git's `diff`, which runs as `--no-index` on a path outside the working tree.
 */
function walksFolders(cmd: string, args: readonly string[]): boolean {
  switch (cmd) {
    case 'rg':
      return true;
    case 'grep':
      return args.some((arg) => clusterBansLetter(arg, ['r', 'R', 'd']) || matchesBannedFlag(arg, ['--recursive', '--dereference-recursive', '--directories']));
    case 'diff':
      return true;
    case 'git':
      return args.find((arg) => !arg.startsWith('-')) === 'diff' || args.some((arg) => matchesBannedFlag(arg, ['--no-index']));
    default:
      return false;
  }
}

/** The operands of a bash-table command (words not starting with `-`, and a lone `-`), which a walker may take as folders. */
function operands(args: readonly string[]): string[] {
  return args.filter(isPositionalOperand);
}

/** Whether `cd` with these arguments leaves the working folder for a place a later relative path cannot be judged from. */
function cdLeavesWorkingFolder(args: readonly string[]): boolean {
  const target = operands(args)[0];
  if (target === undefined || target === '-' || target.startsWith('~') || /^[A-Za-z]:/.test(target)) return true;
  const segments = segmentsOf(target);
  return segments[0] === '' || segments.includes('..');
}

/**
 * The screens every bash-table program gets under either shell, before its rule: network paths, `environ`, and the folders
 * `cd` enters or a walker reads. `wildcards`: arguments are PowerShell wildcard patterns (a cmdlet's), not literal paths.
 */
function nativePathRefusal(cmd: string, args: readonly string[], cwdMoved: boolean, context: ShellCheckContext, dialect: ShellKind): ReadOnlyVerdict | null {
  const screened = networkPathRefusal(args, context, dialect, true, cwdMoved) ?? environRefusal(args, dialect, false, cwdMoved) ?? registryEnvironmentRefusal(args, dialect, false, cwdMoved);
  if (screened) return screened;
  // bash and Git Bash programs read `~name` as that user's home, which no environment variable of the shell names
  const otherHome = args.find((arg) => argumentPaths(arg, dialect).some((part) => /^~/.test(part) && !HOME_PATH.test(part)));
  if (otherHome !== undefined) return deny(`another user's home (\`${otherHome}\`) is not allowed: where it is cannot be checked`);
  if (cmd === 'cd') {
    const target = operands(args)[0];
    if (target !== undefined && segmentsOf(target).some((segment) => segmentNames(segment, 'proc', false))) {
      return deny(`\`cd\` into a \`proc\` folder (\`${target}\`) is not allowed: a later command could read \`environ\` there by a relative name`);
    }
    // PowerShell's `cd` enters a provider (`HKCU:`, `Registry::`), where a later relative name reads that store.
    if (target !== undefined && /^[^\\/:]{2,}:|::/.test(target)) {
      return deny(`\`cd\` into a PowerShell drive or provider other than a file system drive (\`${target}\`) is not allowed`);
    }
  }
  return walksFolders(cmd, args) ? walkRefusal(`\`${cmd}\` reading folders`, args, dialect, cwdMoved, false) : null;
}

// ---------------------------------------------------------------------------
// Bash classification pipeline.
// ---------------------------------------------------------------------------

function classifyBash(command: string, context: ShellCheckContext): ReadOnlyVerdict {
  // Stage 0 — strip provably inert redirections. The stripped string feeds BOTH stage 1 and stage 2,
  // else `>` and `/dev/null` land in the arg list and break the positional-count rule.
  const scannable = stripNoOpRedirections(command);

  // Stage 1 — structural scan.
  const structural = scanStructure(scannable);
  if (structural) return structural;

  // Stage 2 — segmentation; every segment must independently pass. A `cd` changes where the later segments' relative paths point.
  const segments = segment(scannable);
  let cwdMoved = false;
  const places: Places = { drives: new Set(), home: false };
  for (const [index, { text: seg }] of segments.entries()) {
    const trimmed = seg.trim();
    if (trimmed === '') {
      // `ls;` runs `ls` and nothing after it; an empty segment anywhere else, or after `|`, `&&` or `||`, is a syntax error.
      if (index > 0 && index === segments.length - 1 && segments[index - 1]!.endedBy === ';') continue;
      return deny('an empty command segment is not allowed');
    }

    // Stage 3 — first-token rule.
    if (firstTokenIsQuoted(seg)) {
      return deny('a quoted command name is not allowed');
    }
    const tokens = tokenize(seg, 'bash');
    const cmd = tokens[0];
    if (cmd === undefined) {
      return deny('an empty command segment is not allowed');
    }
    const args = tokens.slice(1);

    if (cmd.includes('=')) {
      return deny(`an environment-assignment prefix (\`${cmd}\`) is not allowed`);
    }
    if (cmd.includes('/') || cmd.includes('\\') || cmd.startsWith('.')) {
      return deny(`a path-qualified command (\`${cmd}\`) is not allowed; use a bare read-only command name`);
    }

    const wildcard = unquotedWildcard(seg);
    if (wildcard) {
      return deny(
        `an unquoted wildcard (\`${wildcard.char}\` in \`${wildcard.word}\`) is not allowed: the shell replaces it with file names before the command runs, and a file name can become an option. Quote the pattern and let the tool match it (\`rg -g '*.md' foo\`, \`find src -name '*.ts'\`)`,
      );
    }

    // Path screens run before the table lookup, so an allowlisted reader pointed at such a path is still denied.
    const pathRefusal = nativePathRefusal(cmd, args, cwdMoved, context, 'bash');
    if (pathRefusal) return pathRefusal;
    addPlaces(places, cmd, args, 'bash', true, cwdMoved);
    if (cmd === 'cd' && cdLeavesWorkingFolder(args)) cwdMoved = true;

    const rule = BASH_RULES.get(cmd);
    if (!rule) {
      return deny(`\`${cmd}\` is not a recognized read-only command`);
    }

    // Stage 4 — per-command rule.
    const verdict = applyCommandRule(cmd, args, rule);
    if (!verdict.readOnly) {
      return verdict;
    }
  }

  return proven([], places);
}

// ===========================================================================
// PowerShell classification pipeline (Slice 3) — STRICTER than bash.
//
// PowerShell's grammar is far harder to reason about than POSIX sh, so this classifier is
// deliberately more restrictive. Everything the bash pipeline shares is REUSED (`deny`, `ALLOW`,
// `CommandRule`, `BASH_RULES`, `evalGit`, `evalFlagGated`, `evalExactArgs`, `matchesBannedFlag`,
// `clusterBansLetter`, `tokenize`, `firstTokenIsQuoted`). The bash structural scan / segmenter are
// NOT reused: PS does not use backslash as an escape character (backtick is the PS escape char, and
// it is banned wholesale), and PS must additionally ban scriptblocks `{}`, parentheses `()`, and the
// call operator `&`. So PS gets its OWN structural scan and pipeline splitter below.
//
// The bash `/dev/null` redirection carve-out is DELIBERATELY NOT extended here. PS spells the bit
// bucket `$null`, and `scanStructurePowershell`'s `$` ban is load-bearing — it also stops `$(…)`
// subexpressions and `$env:` reads. Trading a provable structural ban for a semantic one is not worth
// it, so `2>$null` stays blocked on PowerShell (asserted by test).
// ===========================================================================

// ---------------------------------------------------------------------------
// PS Stage 1 — structural scan (PS-specific; backtick is the escape char, `\` is a literal path sep).
// ---------------------------------------------------------------------------

/**
 * The whitespace codepoints PowerShell treats as ARGUMENT SEPARATORS beyond the plain space/tab that the
 * shared `tokenize()` splits on. Verified against pwsh 7 and Windows PowerShell 5.1: each of these breaks
 * a command line into separate arguments, but `tokenize()` keeps them INSIDE a token — so `Get-ChildItem
 * <VT>env:` is one token here (missing the `env:` PSDrive screen) yet two arguments to PowerShell (which
 * dumps every env var). Left unhandled this is an UNDER-BLOCK. We reject the whole class structurally,
 * BEFORE tokenizing, so no exotic-whitespace token ever reaches the arg screen or the flag-ban logic.
 * `\r`/`\n` are covered separately by the multi-line check; the zero-width space `\u200b` is intentionally
 * excluded because PowerShell does NOT treat it as a separator (it stays part of the token, matching
 * `tokenize()` — no split divergence, no under-block).
 */
// eslint-disable-next-line no-control-regex -- VT/FF/NEL are intentional PS argument separators to reject
const PS_ARG_SEPARATOR_WHITESPACE = /[\u000b\u000c\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/;

/**
 * Scan a raw PowerShell command for structural metacharacters that could execute code, redirect, or
 * escape the static token analysis. Returns a DENY verdict naming the offending category, or `null` if
 * structurally clean. Each category returns a DISTINCT reason substring so callers/tests can assert it.
 *
 * States: none / single / double.
 * - Single quotes `'...'` are FULLY LITERAL in PS — nothing inside them expands or executes, only the
 *   closing `'` matters (so `Select-String 'literal $x'` is safe). A `''` inside a single-quoted string
 *   (and `""` inside a double-quoted one) is one literal quote and does not close the string.
 * - `$` and backtick are banned in BOTH none AND double states: PS expands `$var`/`$(...)` and processes
 *   backtick escapes inside double quotes, so `"$(Get-Date)"` MUST be blocked.
 * - Exotic argument-separator whitespace (see `PS_ARG_SEPARATOR_WHITESPACE`) is banned in BOTH none AND
 *   double states: the shared tokenizer does not split on it, so it could smuggle a second argument past
 *   the arg screen / flag-ban logic. Banning it in the double state too is a harmless over-block.
 * - `; & { } ( ) > <` are execution/redirection vectors only OUTSIDE quotes; inside double quotes they
 *   are literal text, so they are banned in the none state only.
 * - PowerShell does NOT use `\` as an escape char (backtick is), so this scan treats `\` as an ordinary
 *   literal path separator — it is never consumed as an escape (unlike the bash scan).
 */
function scanStructurePowershell(command: string): ReadOnlyVerdict | null {
  let state: ScanState = 'none';
  let wordStart = true;
  let parameterWord = false;
  let quotedWord = false;
  // A word that starts with a quote ends at its closing quote; what follows starts another word.
  const closeQuote = (i: number): ReadOnlyVerdict | null => {
    state = 'none';
    if (!quotedWord) return null;
    quotedWord = false;
    wordStart = true;
    parameterWord = false;
    const next = command[i + 1];
    if (next === '.' || next === '[' || command.startsWith('::', i + 1)) {
      return deny(`member access or indexing (\`${next === ':' ? '::' : next}\`) after a quoted word is not allowed`);
    }
    return null;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];

    // PowerShell reads U+2018-U+201B as `'` and U+201C-U+201E as `"`, so each opens or closes a string.
    if (ch !== undefined && ch >= '\u2018' && ch <= '\u201e') return deny('a typographic quote character is not allowed');

    if (state === 'single') {
      // Single quotes are fully literal; a doubled `''` is one literal quote.
      if (ch === "'") {
        if (command[i + 1] === "'") i++;
        else {
          const verdict = closeQuote(i);
          if (verdict) return verdict;
        }
      }
      continue;
    }

    // Banned in BOTH none and double states (newlines, exotic arg-separator whitespace, PS escape
    // char, PS expansion). The whitespace class is rejected here — BEFORE tokenizing — because the
    // shared tokenizer only splits on space/tab, so an unhandled separator would smuggle a second
    // argument past the PSDrive/flag screens (a real under-block, e.g. `Get-ChildItem \u000benv:`).
    if (ch === '\n' || ch === '\r') return deny('multi-line commands are not allowed');
    if (ch !== undefined && PS_ARG_SEPARATOR_WHITESPACE.test(ch)) {
      return deny('an unsupported whitespace character is not allowed');
    }
    if (ch === '`') return deny('the PowerShell escape character (backtick) is not allowed');
    if (ch === '$') return deny('variable or subexpression expansion (`$`) is not allowed');

    if (state === 'double') {
      // Inside double quotes, `; & { } ( ) > <` are literal; a doubled `""` is one literal quote.
      if (ch === '"') {
        if (command[i + 1] === '"') i++;
        else {
          const verdict = closeQuote(i);
          if (verdict) return verdict;
        }
      }
      continue;
    }

    // none state.
    if (ch === ' ' || ch === '\t' || ch === '|') {
      wordStart = true;
      parameterWord = false;
      continue;
    }
    if (wordStart && ch === '-' && command[i + 1] !== '-') parameterWord = true;
    if (ch === "'" || ch === '"') {
      quotedWord = wordStart;
      wordStart = false;
      state = ch === "'" ? 'single' : 'double';
      continue;
    }
    wordStart = false;
    // PowerShell ends a `-name` parameter word at `:` or before `.` or `[` and passes what follows as another argument.
    if (parameterWord && (ch === ':' || ch === '.' || ch === '[')) {
      return deny(`a \`-parameter\` word holding \`${ch}\` is not allowed under PowerShell`);
    }
    // PowerShell reads an en dash, em dash or horizontal bar as `-` when it starts a parameter.
    if (ch !== undefined && ch >= '\u2013' && ch <= '\u2015') return deny('a typographic dash outside quotes is not allowed');
    // `@name` splats a variable, `@env:NAME` included, into arguments.
    if (ch === '@') return deny('splatting (`@`) is not allowed');
    // A `;` with only blanks after it ends the one statement and starts no other.
    if (ch === ';' && !/^[ \t]*$/.test(command.slice(i + 1))) return deny('a statement separator (`;`) is not allowed');
    if (ch === '&') return deny('the call/background operator (`&`) is not allowed');
    if (ch === '{' || ch === '}') return deny('a script block (`{`/`}`) is not allowed');
    if (ch === '(' || ch === ')') return deny('a parenthesized expression (`(`/`)`) is not allowed');
    if (ch === '>') return deny('redirection (`>`) is not allowed');
    if (ch === '<') return deny('redirection (`<`) is not allowed');
    // After `--%` PowerShell passes the rest of the line verbatim and expands `%NAME%` environment variables.
    if (ch === '-' && command.startsWith('--%', i)) return deny('the stop-parsing token (`--%`) is not allowed');
  }

  if (state !== 'none') return deny('an unbalanced quote is not allowed');
  return null;
}

// ---------------------------------------------------------------------------
// PS Stage 2 — pipeline splitter (split on unquoted `|` ONLY; no `\` escape).
// ---------------------------------------------------------------------------

/**
 * Split a (structurally validated) PowerShell command into pipeline stages on unquoted `|`. Statement
 * separators (`;`) and the call operator (`&`) are already structurally banned, so `|` is the only
 * splitter. Quote-aware so `Select-String 'a|b'` stays a single segment. PS does NOT treat `\` as an
 * escape char, so backslashes are copied verbatim (never consume the next character).
 */
function splitPowershellPipeline(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let state: ScanState = 'none';
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];

    if (state === 'single') {
      current += ch;
      if (ch === "'") state = 'none';
      continue;
    }
    if (state === 'double') {
      current += ch;
      if (ch === '"') state = 'none';
      continue;
    }

    // none state — no backslash escape in PowerShell.
    if (ch === "'") {
      state = 'single';
      current += ch;
      continue;
    }
    if (ch === '"') {
      state = 'double';
      current += ch;
      continue;
    }
    if (ch === '|') {
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments;
}

// ---------------------------------------------------------------------------
// PS alias map + rule table.
// ---------------------------------------------------------------------------

/**
 * Common PowerShell aliases the model emits constantly → their canonical cmdlet (all lowercased). The
 * incoming command token is lowercased and resolved through this map BEFORE the PS-table lookup, so the
 * rules live once on the canonical name. `ls`/`cat`/`pwd`/`echo`/`sort` are deliberately ABSENT — the
 * bash-table-first lookup already covers them with the correct, stricter native-binary rules. `write` is absent too:
 * pwsh on Linux and macOS has no such alias and runs write(1), which messages another user's terminal.
 */
const PS_ALIASES: ReadonlyMap<string, string> = new Map<string, string>([
  ['dir', 'get-childitem'],
  ['gci', 'get-childitem'],
  ['gc', 'get-content'],
  ['type', 'get-content'],
  ['gl', 'get-location'],
  ['gi', 'get-item'],
  ['sls', 'select-string'],
  ['select', 'select-object'],
  ['measure', 'measure-object'],
  ['ft', 'format-table'],
  ['fl', 'format-list'],
  ['fw', 'format-wide'],
]);

/**
 * The PowerShell allowlist, keyed by LOWERCASED canonical cmdlet name (PS is case-insensitive, so the
 * incoming token is lowercased before lookup). Every entry is `always`: these are pure readers/
 * formatters whose only dangerous parameters take scriptblocks — and scriptblocks (`{`) are already
 * structurally impossible per `scanStructurePowershell`. A cmdlet absent from this table is denied.
 *
 * DELIBERATELY ABSENT (→ default deny): `Get-Help` (its `-Online` switch launches a browser and PS
 * parameter abbreviation makes a flag ban fragile), `Where-Object`/`ForEach-Object` (scriptblocks),
 * `Invoke-*`, `Set-*`, `Out-File`, `Start-Process`, `New-*`, `Remove-*`, `cmd`, `powershell`, `pwsh`.
 * `git` is NOT here — it resolves via BASH-TABLE-FIRST (`BASH_RULES.get('git')` → `evalGit`).
 */
const PS_RULES: ReadonlyMap<string, CommandRule> = new Map<string, CommandRule>([
  ['get-childitem', { kind: 'always' }],
  ['get-content', { kind: 'always' }],
  ['get-item', { kind: 'always' }],
  ['get-itemproperty', { kind: 'always' }],
  ['get-location', { kind: 'always' }],
  ['get-date', { kind: 'always' }],
  // Command lines are public (/proc/<pid>/cmdline is 0444; CWE-214 makes a secret there its program's bug), environments are not.
  ['get-process', { kind: 'always' }],
  ['get-service', { kind: 'always' }],
  ['get-command', { kind: 'always' }],
  ['get-member', { kind: 'always' }],
  ['select-string', { kind: 'always' }],
  ['select-object', { kind: 'always' }],
  ['measure-object', { kind: 'always' }],
  ['test-path', { kind: 'always' }],
  ['resolve-path', { kind: 'always' }],
  ['split-path', { kind: 'always' }],
  ['join-path', { kind: 'always' }],
  ['sort-object', { kind: 'always' }],
  ['format-table', { kind: 'always' }],
  ['format-list', { kind: 'always' }],
  ['format-wide', { kind: 'always' }],
  ['out-string', { kind: 'always' }],
  ['write-output', { kind: 'always' }],
]);

/**
 * PSDrive read screen. `env:`/`function:`/`variable:` PSDrive reads (`gci env:`, `Get-Content env:PATH`)
 * dump process secrets, so ANY token (command OR argument) matching one of these prefixes denies,
 * case-insensitively, BEFORE the table lookup. `variable:` is harmless in a fresh process but is blocked
 * for symmetry with `env:`/`function:`. Applied to the already-tokenized (unquoted) values. A provider-qualified path
 * (`Environment::NAME`, `Microsoft.PowerShell.Core\Function::x`) reaches the same stores without a drive. A cmdlet
 * binds each element of a comma list (`x,env:NAME`) as its own path, so each element is screened.
 */
function screenPsDriveTokens(tokens: readonly string[]): ReadOnlyVerdict | null {
  for (const raw of tokens.flatMap((token) => token.split(','))) {
    const token = raw.replace(/^[^\\]*\\(?=(?:environment|function|variable)::)/i, '');
    if (/^env:/i.test(token) || /^environment::/i.test(token)) {
      return deny('reading the `env:` PSDrive is not allowed (it exposes environment secrets)');
    }
    if (/^function:/i.test(token)) {
      return deny('reading the `function:` PSDrive is not allowed');
    }
    if (/^variable:/i.test(token)) {
      return deny('reading the `variable:` PSDrive is not allowed');
    }
  }
  return null;
}

/**
 * PowerShell parameters that turn an otherwise read-only cmdlet into a HANG (or mutation), keyed by
 * canonical (lowercased) cmdlet name. Each value is a list of LOWERCASED minimal parameter prefixes that
 * still bind the dangerous parameter. PowerShell accepts any UNAMBIGUOUS leading substring of a parameter
 * name, so `-Wait` and `-Wai` both bind Get-Content's `-Wait` (follow mode), while `-Wa`/`-W` are
 * ambiguous with `-WarningAction`/`-WarningVariable` and ERROR out — `-wai` is the shortest spelling that
 * runs. pi's PowerShell tool has a 120s default timeout, so a `-Wait` follow stalls the turn for two
 * minutes: the same hang class as the banned bash `tail -f`. An exact `-Wait` token ban would be leaky
 * (the `-Wai` abbreviation slips through), so we ban the whole prefix family.
 */
const PS_BANNED_PARAM_PREFIXES: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ['get-content', ['-wai']], // -Wait / -Wai — follow mode, hangs the turn
  ['cat', ['-wai']], // Windows PowerShell aliases `cat` to Get-Content, ahead of the bash-table rule
]);

/**
 * Deny any argument that binds a hang-inducing PowerShell parameter of the resolved cmdlet (see
 * `PS_BANNED_PARAM_PREFIXES`). Case-insensitive prefix match; a `-Wait:$true`-style value is already
 * impossible because `$` is banned structurally.
 */
function screenPsBannedParams(canonical: string, args: readonly string[]): ReadOnlyVerdict | null {
  const prefixes = PS_BANNED_PARAM_PREFIXES.get(canonical);
  if (!prefixes) return null;
  for (const arg of args) {
    const lowered = arg.toLowerCase();
    for (const prefix of prefixes) {
      if (lowered.startsWith(prefix)) {
        return deny(`\`${canonical}\` with \`${arg}\` (follow/wait mode) is not allowed because it hangs the turn`);
      }
    }
  }
  return null;
}

/**
 * Deny a native command argument whose argv the program may not receive as one value. Windows PowerShell 5.1's legacy
 * argument passing rebuilds a command line without escaping, so the program's parser re-splits an argument holding `"`,
 * drops an empty one, and reads a trailing `\` of an argument it wrapped in quotes as escaping the closing quote.
 * pwsh 7 passes an unquoted `,` list holding a quoted element as several arguments. An MSYS2 program (Git's usr/bin)
 * parses its own command line, removing `'`, brace-expanding `{a,b}` and replacing `@file` with the file's words.
 */
function screenPsNativeArgs(segment: string, args: readonly string[]): ReadOnlyVerdict | null {
  let quote: string | undefined;
  for (const ch of segment) {
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === ',') {
      return deny('an unquoted `,` in a native command is not allowed under PowerShell');
    }
  }
  for (const arg of args) {
    if (arg === '') return deny('an empty argument to a native command is not allowed under PowerShell');
    if (arg.startsWith('@')) return deny(`a native command argument starting with \`@\` (\`${arg}\`) is not allowed under PowerShell`);
    const reparsed = /["'{}]/.exec(arg);
    if (reparsed) return deny(`a native command argument holding \`${reparsed[0]}\` (\`${arg}\`) is not allowed under PowerShell`);
    if (/\s/.test(arg) && arg.endsWith('\\')) {
      return deny(`a native command argument with whitespace ending in \`\\\` (\`${arg}\`) is not allowed under PowerShell`);
    }
  }
  return null;
}

/** Apply a `CommandRule` (shared shape) to a resolved command + args — the SAME switch bash uses. */
function applyCommandRule(cmd: string, args: readonly string[], rule: CommandRule): ReadOnlyVerdict {
  switch (rule.kind) {
    case 'always':
      return ALLOW;
    case 'flagGated':
      return evalFlagGated(cmd, args, rule.bannedFlags, rule.bannedShortLetters);
    case 'exactArgs':
      return evalExactArgs(cmd, args, rule.allowed);
    case 'git':
      return evalGit(args);
    case 'sedPrint':
      return evalSedPrint(args);
    case 'date':
      return evalDate(args);
  }
}

// ---------------------------------------------------------------------------
// PowerShell classification pipeline.
// ---------------------------------------------------------------------------

function classifyPowershell(command: string, context: ShellCheckContext): ReadOnlyVerdict {
  // PS Stage 1 — structural scan (bans backtick/$/{}/()/;/&/></ newlines outside single quotes).
  const structural = scanStructurePowershell(command);
  if (structural) return structural;

  // PS Stage 2 — split into pipeline stages on unquoted `|`; every stage must independently pass. Stage 1 admits a `;` only
  // as the last character before trailing blanks, outside quotes, so it is dropped here.
  const segments = splitPowershellPipeline(command.replace(/;[ \t]*$/, ''));
  const stages: Array<{ seg: string; cmd: string; args: string[] }> = [];
  for (const seg of segments) {
    const trimmed = seg.trim();
    if (trimmed === '') {
      return deny('an empty command segment is not allowed');
    }

    // Dot-sourcing: a stage whose first non-space chars are `.` then whitespace (`. ./x.ps1`) executes
    // the sourced script in the current scope. Distinct category, checked before tokenizing.
    if (/^\.\s/.test(trimmed)) {
      return deny('dot-sourcing (leading `. `) is not allowed');
    }

    // A quoted command name (`'Get-Content' x`) is a smuggling signal, denied exactly as in bash.
    if (firstTokenIsQuoted(seg)) {
      return deny('a quoted command name is not allowed');
    }

    // PowerShell quoting: `\` is a literal character and only a doubled quote escapes, so `"x\"` is the whole string `x\`.
    const tokens = tokenize(seg, 'powershell');
    const cmd = tokens[0];
    if (cmd === undefined) {
      return deny('an empty command segment is not allowed');
    }
    stages.push({ seg, cmd, args: tokens.slice(1) });
  }

  // A pipeline that hands a listing to Get-Content, Select-String or `cat` reads every file the listing names
  // (`Get-ChildItem /proc/self | Get-Content`), so the other stages' arguments are folders it walks.
  const readsListing = stages.length > 1 && stages.some(isPsContentReader);
  const cwdMoved = stages.some((stage) => stage.cmd === 'cd' && cdLeavesWorkingFolder(stage.args));
  // PowerShell searches PATH for a command name before it loads the module of the cmdlet that name means.
  const commandNames: string[] = [];
  const places: Places = { drives: new Set(), home: false };
  for (const stage of stages) {
    const { seg, cmd, args } = stage;

    // PSDrive read screen over ALL tokens, BEFORE the table lookup (an allowlisted cmdlet reading
    // `env:` is still denied).
    const psDrive = screenPsDriveTokens([cmd, ...args]);
    if (psDrive) return psDrive;

    // Command-token path/assignment checks — identical to bash (over-blocking is acceptable).
    if (cmd.includes('=')) {
      return deny(`an environment-assignment prefix (\`${cmd}\`) is not allowed`);
    }
    if (cmd.includes('/') || cmd.includes('\\') || cmd.startsWith('.')) {
      return deny(`a path-qualified command (\`${cmd}\`) is not allowed; use a bare read-only command name`);
    }

    // Lookup order — BASH-TABLE-FIRST (platform-safety rule). On Linux/macOS pwsh, `sort`/`cat`/`ls`
    // are native binaries (not shadowed by aliases), so they MUST inherit the stricter bash rule (e.g.
    // `sort` bans `-o`). `git` is in the bash table (kind:'git'), so `git status`/`git commit` route
    // through the shared `evalGit` automatically — no separate PS git entry exists or is needed.
    // PowerShell on Windows resolves `expand` to expand.exe, the cabinet expander, which writes its destination operand.
    const bashRule = cmd === 'expand' ? undefined : BASH_RULES.get(cmd);
    if (bashRule) {
      const nativeArgs = screenPsNativeArgs(seg, args);
      if (nativeArgs) return nativeArgs;
      const wildcard = args.find((arg) => /[*?[]/.test(arg));
      if (wildcard !== undefined) {
        return deny(
          `a wildcard in a native command's argument (\`${wildcard}\`) is not allowed under PowerShell, quoted or not: Git's MSYS2 programs on Windows and pwsh on Linux and macOS replace it with file names before the program runs, and a file name can become an option. Match with a cmdlet instead (\`Get-ChildItem src -Filter *.ts\`, \`Select-String foo -Path *.md\`) or a type filter (\`rg -t md foo\`)`,
        );
      }
      const pathRefusal = nativePathRefusal(cmd, args, cwdMoved, context, 'powershell');
      if (pathRefusal) return pathRefusal;
      // a bash-table name may run a Git Bash program, which reads its arguments as Cygwin paths
      addPlaces(places, cmd, args, 'powershell', true, cwdMoved);
      if (readsListing && !isPsContentReader(stage)) {
        const walk = walkRefusal(`\`${cmd}\` piped to a file reader`, args, 'powershell', cwdMoved, false);
        if (walk) return walk;
      }
      const aliasedParam = screenPsBannedParams(cmd, args);
      if (aliasedParam) return aliasedParam;
      const verdict = applyCommandRule(cmd, args, bashRule);
      if (!verdict.readOnly) return verdict;
      // PowerShell tries `Get-<name>` for a name it finds no command for.
      commandNames.push(cmd, ...(PS_WINDOWS_ALIAS_TARGETS.get(cmd) ?? []), `get-${cmd}`);
      continue;
    }

    // Not a native/bash command — resolve as a PowerShell cmdlet (case-insensitive; alias → canonical).
    const canonical = psCanonical(cmd);
    const psRule = PS_RULES.get(canonical);
    if (!psRule) {
      return deny(`\`${cmd}\` is not a recognized read-only PowerShell command`);
    }
    // A cmdlet matches its path arguments as wildcard patterns itself, so each screen tests the names it guards against them.
    const pathRefusal =
      networkPathRefusal(args, context, 'powershell', false, cwdMoved) ?? environRefusal(args, 'powershell', true, cwdMoved) ?? registryEnvironmentRefusal(args, 'powershell', true, cwdMoved);
    if (pathRefusal) return pathRefusal;
    addPlaces(places, canonical, args, 'powershell', false, cwdMoved);
    if (readsListing && !isPsContentReader(stage)) {
      const walk = walkRefusal(`\`${cmd}\` piped to a file reader`, args, 'powershell', cwdMoved, true);
      if (walk) return walk;
    }
    // Screen hang-inducing parameters (e.g. Get-Content -Wait) before applying the base rule.
    const bannedParam = screenPsBannedParams(canonical, args);
    if (bannedParam) return bannedParam;
    const verdict = applyCommandRule(canonical, args, psRule);
    if (!verdict.readOnly) return verdict;
    commandNames.push(canonical);
  }

  return proven(commandNames, places);
}

/** The cmdlets bash-table names are aliases of on Windows. */
const PS_WINDOWS_ALIAS_TARGETS: ReadonlyMap<string, readonly string[]> = new Map([
  ['cat', ['get-content']],
  ['cd', ['set-location']],
  ['diff', ['compare-object']],
  ['echo', ['write-output']],
  ['ls', ['get-childitem']],
  ['pwd', ['get-location']],
  ['sort', ['sort-object']],
]);

/** A cmdlet name, lowercased, with an alias resolved. */
function psCanonical(cmd: string): string {
  const lowered = cmd.toLowerCase();
  return PS_ALIASES.get(lowered) ?? lowered;
}

/** Whether a pipeline stage reads the files its input names: Get-Content, Select-String, or `cat`, Windows' alias of Get-Content. */
function isPsContentReader(stage: { readonly cmd: string }): boolean {
  const canonical = psCanonical(stage.cmd);
  return stage.cmd === 'cat' || canonical === 'get-content' || canonical === 'select-string';
}

// ---------------------------------------------------------------------------
// Public entry point.
// ---------------------------------------------------------------------------

/**
 * Upper bound on the command string this classifier will even look at. Every stage is a linear
 * character walk, but they run SYNCHRONOUSLY on the extension host, so a pathological input still buys
 * editor-freeze time proportional to its length. No legitimate read-only command approaches this, and
 * refusing early is both cheaper and more honest than classifying it.
 */
export const MAX_COMMAND_LENGTH = 8192;

/** The longest bash text the control-file gate parses: the Bash tool refuses a longer command on every shell and transport, so the gate parses every command a shell runs. */
export const MAX_PARSED_COMMAND_LENGTH = 24_576;

/**
 * Classify a shell command as provably read-only (safe to auto-run in plan mode) or not. Fails closed:
 * any command not positively recognized as read-only returns a DENY verdict with a category-naming
 * reason. Both bash and PowerShell are supported; PowerShell is classified more strictly.
 */
export function classifyReadOnlyShellCommand(shell: ShellKind, command: string, context: ShellCheckContext): ReadOnlyVerdict {
  if (command.length > MAX_COMMAND_LENGTH) {
    return deny(`the command is too long to classify (over ${MAX_COMMAND_LENGTH} characters)`);
  }
  if (shell === 'powershell') {
    return classifyPowershell(command, context);
  }
  return classifyBash(command, context);
}

/** A character standing for computed text: a word holding it is computed. */
export const COMPUTED_TEXT = '\u0000';

/** `$$` in a pattern word (`ShellRedirect.pattern`), bash's own spelling of it, which every other reader takes as a computed part. */
export const PROCESS_ID = '${$}';

/** The builtins whose `NAME=value` operands are assignments. */
export const DECLARATION_BUILTINS: ReadonlySet<string> = new Set(['export', 'declare', 'local', 'readonly', 'typeset']);

/**
 * A word's literal text, a variable it expands as `$NAME` or `${NAME}` (`quoted` inside double quotes), a `~` it
 * expands to the shell's HOME, or a `$(...)` command substitution: its parsed body (also in the segment's
 * `substitutions`) and the body as written.
 */
export type ShellPart =
  | string
  | { readonly variable: string; readonly quoted: boolean }
  | { readonly tilde: true }
  | { readonly substitution: ShellStructure; readonly body: string; readonly quoted: boolean };

export interface ShellAssignment {
  readonly name: string;
  readonly value: string | undefined;
  /** The value as written, quotes and expansions included; absent when the text does not give it (a `for` variable). */
  readonly raw?: string;
  /** The offset of the name in the parsed text. */
  readonly offset: number;
  /** Written `+=`. */
  readonly append: boolean;
  /** The value's parts, when only variables, `~` and `$(...)` make it computed. */
  readonly template?: readonly ShellPart[];
}

/** One simple command: its leading assignments and its words, each undefined when any part of it is computed. */
export interface ShellSegment {
  readonly assignments: readonly ShellAssignment[];
  readonly words: ReadonlyArray<string | undefined>;
  /** Each word as written, quotes and expansions included. */
  readonly rawWords: readonly string[];
  /** Each computed word's parts, when only variables, `~` and `$(...)` make it computed; undefined for the other words. */
  readonly templates: ReadonlyArray<readonly ShellPart[] | undefined>;
  /** Each word neither `words` nor `templates` gives, as a pattern (`ShellRedirect.pattern`); undefined for the other words. */
  readonly patterns: ReadonlyArray<string | undefined>;
  /** Each word's offset in the parsed text. */
  readonly offsets: readonly number[];
  /** The parsed bodies of `$()`, backticks and process substitutions in this command; they run before it. */
  readonly substitutions: readonly ShellStructure[];
  /** This command's redirections, in the order they are written. */
  readonly redirects: readonly ShellRedirect[];
  /** The heredocs this command reads, in the order they are written. */
  readonly heredocs: readonly ShellHeredoc[];
  /**
   * Whether a pipe feeds this command's standard input: it directly follows `|` or `|&` at its own level. False for a command
   * inside a compound command a pipe feeds (`a | { b; }`), which may read it or not.
   */
  readonly pipesIn: boolean;
  /** Whether a pipe takes this command's output: it, or the compound command it is in, ends with `|` or `|&`. */
  readonly pipesOut: boolean;
  /**
   * Whether the command runs exactly once where it stands: outside every compound command and `( )`, not after `&&`, `||`
   * or `|`, and neither piped nor put in the background.
   */
  readonly unconditional: boolean;
  /**
   * `&&` or `||` when the command runs only where the segment before it succeeded or failed: it follows that operator
   * directly, after a simple command that is not negated, with no compound command or reserved word between.
   */
  readonly guard?: '&&' | '||';
  /**
   * Whether the command runs exactly once each time a walk passes it, given its guard and each `if` branch it is in: not in
   * a pipeline or a background job, and not in a compound command that follows `&&`, `||` or `|`, is piped or is put in
   * the background.
   */
  readonly sequential: boolean;
  /**
   * The complete command it belongs to, counted from 0: bash reads one whole, up to a line break outside every compound
   * command and after no `&&`, `||` or `|`, before it runs any of it.
   */
  readonly line: number;
}

/** A run of segments, which stay flat in `ShellStructure.segments`. */
export interface ShellRange {
  readonly start: number;
  /** The index after the range's last segment. */
  readonly end: number;
}

/** A `for`, `while` or `until` loop over a run of segments, which stay flat in `ShellStructure.segments`. */
export interface ShellLoop {
  /** The first segment that repeats: a `while` or `until` condition, or the body after a `for` header. */
  readonly start: number;
  /** The index after the loop's last segment. */
  readonly end: number;
  /** A `for` header's segment, which runs once: its variable's assignment and the substitutions in its list. */
  readonly header?: number;
  readonly variable?: string;
  /**
   * Each list item's parts, a literal item as one string; absent without an `in` list, for `for ((`, and when an item is
   * a glob or a brace expansion or has any part that is not literal text, a plain variable, `~` or `$(...)`.
   */
  readonly items?: ReadonlyArray<readonly ShellPart[]>;
  /** The offsets in the parsed text of an `in` list's first word's start and its last word's end. */
  readonly list?: readonly [number, number];
  /** Each word of an `in` list as a pattern (`ShellRedirect.pattern`), whose expansions bash gives the variable. */
  readonly patterns?: readonly string[];
}

export interface ShellHeredoc {
  /** The body's lines as written, up to its delimiter line. */
  readonly body: string;
  /** The body's offset in the parsed text. */
  readonly offset: number;
  /** Whether the delimiter was quoted, so bash expands nothing in the body. */
  readonly quoted: boolean;
  /** The operator as written, its file descriptor number included (`<<`, `<<-`, `3<<`). */
  readonly operator: string;
}

export interface ShellRedirect {
  /** `file`: the word names a file the command opens. `string`: a here-string's word, which is data. */
  readonly kind: 'file' | 'string';
  /** The operator as written, its file descriptor number included (`>`, `2>>`, `&>`, `<`, `>&`, `<<<`). */
  readonly operator: string;
  /** The word's text, undefined when any part of it is computed, as `ShellSegment.words`. */
  readonly word: string | undefined;
  /** The word as written, quotes and expansions included. */
  readonly raw: string;
  /** The word's offset in the parsed text. */
  readonly offset: number;
  /** The word's parts, when only variables, `~` and `$(...)` make it computed, as `ShellSegment.templates`. */
  readonly template: readonly ShellPart[] | undefined;
  /**
   * When neither `word` nor `template` gives it (a glob, a brace expansion, another computed part): the word as bash's
   * pattern, its unquoted `*`, `?`, `[`, `{`, `,` and `}` live and every quoted or escaped special character after a
   * backslash, a variable as `${NAME}`, `$$` as `${$}` (`PROCESS_ID`), `~` as itself and any other computed part as `$()`. An unquoted `$NAME` right before
   * an unquoted `{`, and an unquoted `$` that starts no expansion, stay as written with the name characters quoted after them
   * escaped, since bash expands braces before it reads a name. The tilde prefixes `~+`, `~-` and `~N` are `${PWD}`,
   * `${OLDPWD}` and `${DIRSTACK}`.
   */
  readonly pattern: string | undefined;
}

export interface ShellStructure {
  /** In the order they run; a compound command's redirections are a segment before its first one, run once, when they run a substitution. */
  readonly segments: readonly ShellSegment[];
  /** The redirections no segment holds: a compound command's or a subshell's (`{ ...; } > log`), and a command's of nothing else (`> f`). */
  readonly redirects: readonly ShellRedirect[];
  /** In the order they open, so an outer loop comes before the loops inside it. */
  readonly loops: readonly ShellLoop[];
  /** The `( )` subshells, in the order they open. */
  readonly subshells: readonly ShellRange[];
  /**
   * The branches of each `if`, in the order they open, each running whole or not at all: from `then` or `else` to the next
   * `elif`, `else` or `fi`, and from `elif` to the same, its condition included, with the body after its `then` a branch
   * inside it, since the condition may fail.
   */
  readonly branches: readonly ShellRange[];
  /**
   * The spans of the parsed text where a `$` is literal, substitution bodies bash parses as written included: single-quoted
   * and `$'...'` strings, a backslash with the character after it except in single quotes or a double-quoted `${...}`, a
   * comment, a quoted heredoc's body, and an unquoted one's escapes. A span missing here leaves text live. `${x@P}` expands
   * the value's text again, so text inert where it was assigned may run (`promptExpansions`).
   */
  readonly inert: ReadonlyArray<readonly [number, number]>;
  /** A `<(...)` or `>(...)` the parse read at this level, an unquoted `${...}`'s operand included, outside its substitutions. */
  readonly processSubstitutions: boolean;
  /**
   * Text bash expands again, here or in any substitution: `@P}`, a value's prompt expansion, in a `${...}`, an arithmetic
   * expansion or an unquoted heredoc line, and a `$'...'` bash decodes and expands again (`reexpandedTexts`), whose decoded
   * text's substitutions are parsed too.
   */
  readonly promptExpansions: boolean;
  /**
   * Syntax the parse cannot follow: an unbalanced quote, substitution or compound command, a word after a compound
   * command's closing word, a heredoc without its end, a function or `case`.
   */
  readonly unparsable: boolean;
  /** The parse stopped where expansions nest deeper than MAX_EXPANSION_NESTING, which bash still runs. */
  readonly tooDeep?: true;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

const RESERVED_SKIP: ReadonlySet<string> = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}', 'time']);
// The reserved words that open a compound command, each with the word that closes it.
const COMPOUND_CLOSER: ReadonlyMap<string, string> = new Map([
  ['if', 'fi'],
  ['while', 'done'],
  ['until', 'done'],
  ['for', 'done'],
  ['{', '}'],
]);
const COMPOUND_CLOSE: ReadonlySet<string> = new Set(COMPOUND_CLOSER.values());
const RESERVED_UNPARSABLE: ReadonlySet<string> = new Set(['case', 'esac', 'function', 'select', 'coproc']);
// Unquoted, these make a word a glob, whose value the text does not give.
const GLOB_CHARS = '*?[';
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
// A declaration builtin's operand that assigns, an array element included.
const DECLARED = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;
const ARITHMETIC_TEST = /^-(eq|ne|lt|le|gt|ge)$/;
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NAME_AT = /[A-Za-z_][A-Za-z0-9_]*/y;

/** Index of the `'` closing the `$'` quote whose `'` is at `open`, where a backslash escapes the next character; -1 when unbalanced. */
function closingAnsiQuote(text: string, open: number): number {
  for (let i = open + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === "'") return i;
  }
  return -1;
}

const ANSI_C_ESCAPES: Readonly<Record<string, string>> = {
  a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?',
};

/**
 * The text bash makes of a `$'...'` quote's body (`ansicstr`); undefined for what it decodes by locale (a `\u` or `\U`
 * past ASCII), a byte past 0x7f, which is no character alone, and a NUL, which ends bash's string.
 */
function ansiCText(body: string): string | undefined {
  let text = '';
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== '\\' || i + 1 >= body.length) {
      text += body[i];
      continue;
    }
    const c = body[++i]!;
    const named = ANSI_C_ESCAPES[c];
    if (named !== undefined) {
      text += named;
      continue;
    }
    let code: number;
    if (c >= '0' && c <= '7') {
      code = Number(c);
      for (let k = 0; k < 2 && /[0-7]/.test(body[i + 1] ?? ''); k++) code = code * 8 + Number(body[++i]);
      code &= 0xff;
    } else if (c === 'x' || c === 'u' || c === 'U') {
      const most = c === 'x' ? 2 : c === 'u' ? 4 : 8;
      let digits = '';
      while (digits.length < most && /[0-9A-Fa-f]/.test(body[i + 1] ?? '')) digits += body[++i];
      if (digits === '') {
        text += `\\${c}`;
        continue;
      }
      code = parseInt(digits, 16);
    } else if (c === 'c' && i + 1 < body.length) {
      // bash reads `\c\\` as one control character made of both backslashes
      const target = body[++i]!;
      if (target === '\\' || target.charCodeAt(0) > 0x7f) return undefined;
      code = target === '?' ? 0x7f : target.toUpperCase().charCodeAt(0) & 0x1f;
    } else {
      text += `\\${c}`;
      continue;
    }
    if (code === 0 || code > 0x7f) return undefined;
    text += String.fromCharCode(code);
  }
  return text;
}

// The quoted characters a pattern word escapes (ShellRedirect.pattern): those bash would read as a pattern's, a brace's, a quote's or an expansion's.
const PATTERN_SPECIAL = /[\\*?[\]{},$'"`()<>!\s]/g;
const PATTERN_SPECIAL_OR_NAME = /[\\*?[\]{},$'"`()<>!\s\w]/g;

// How deep the closers below may nest into each other's expansions; deeper, a text reads as unbalanced, since each level takes call stack.
export const MAX_EXPANSION_NESTING = 512;
let expansionNesting = 0;
// How many times the bound stopped a closer, which tells `parseShellStructure` that it did (`ShellStructure.tooDeep`).
let nestingStops = 0;

/** `end()` one nesting level deeper; -1 past MAX_EXPANSION_NESTING. */
function nestedEnd(end: () => number): number {
  if (expansionNesting >= MAX_EXPANSION_NESTING) {
    nestingStops++;
    return -1;
  }
  expansionNesting++;
  try {
    return end();
  } finally {
    expansionNesting--;
  }
}

/** End index of the `$()`, `${}` or backtick expansion starting at `at`, `at` itself when none starts there, -1 when unbalanced. */
export function expansionEnd(text: string, at: number): number {
  if (text[at] === '`') return closingBacktick(text, at);
  if (text[at] !== '$') return at;
  if (text[at + 1] === '(') return nestedEnd(() => substitutionEnd(text, at));
  if (text[at + 1] === '{') return nestedEnd(() => closingBrace(text, at + 1));
  if (text[at + 1] === "'") return closingAnsiQuote(text, at + 1);
  return at;
}

/** Index of the `"` closing the one at `open`, skipping escapes and the expansions inside; -1 when unbalanced. */
export function closingDoubleQuote(text: string, open: number): number {
  for (let i = open + 1; i < text.length; i++) {
    if (text[i] === '\\') {
      i++;
      continue;
    }
    if (text[i] === '"') return i;
    if (text[i] === '`' || (text[i] === '$' && (text[i + 1] === '(' || text[i + 1] === '{'))) {
      i = expansionEnd(text, i);
      if (i < 0) return -1;
    }
  }
  return -1;
}

/** End index of the `$(` at `dollar`: arithmetic when bash reads it so, else a command substitution read as a script; -1 when unbalanced. */
function substitutionEnd(text: string, dollar: number): number {
  if (text[dollar + 2] === '(') {
    const end = closingParen(text, dollar + 1, false);
    if (end >= 0 && isArithmetic(text, dollar, end)) return end;
  }
  return closingParen(text, dollar + 1, true);
}

/**
 * Index of the `)` closing the `(` at `open`, skipping quotes, expansions and nested parentheses; -1 when unbalanced.
 * In a `script` it also skips comments and heredoc bodies, as bash does; arithmetic has neither (`<<` is a shift there).
 */
function closingParen(text: string, open: number, script: boolean): number {
  let depth = 0;
  let wordStart = true;
  const heredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    const atWordStart = wordStart;
    wordStart = /[\s;&|()<>]/.test(ch);
    if (ch === '\\') {
      i++;
      continue;
    }
    if (script && ch === '#' && atWordStart) {
      const end = text.indexOf('\n', i);
      if (end < 0) return -1;
      i = end - 1;
      continue;
    }
    if (script && ch === '\n') {
      for (const doc of heredocs.splice(0)) {
        let found = false;
        while (!found && i < text.length - 1) {
          const lineEnd = text.indexOf('\n', i + 1);
          const line = text.slice(i + 1, lineEnd < 0 ? text.length : lineEnd).replace(/\r$/, '');
          i = lineEnd < 0 ? text.length : lineEnd;
          found = (doc.stripTabs ? line.replace(/^\t+/, '') : line) === doc.delimiter;
        }
        if (!found) return -1;
      }
      continue;
    }
    if (script && ch === '<' && text[i + 1] === '<') {
      if (text[i + 2] === '<') {
        i += 2;
        continue;
      }
      const stripTabs = text[i + 2] === '-';
      const at = i + (stripTabs ? 3 : 2);
      const word = heredocDelimiter(text.slice(at));
      if (!word) return -1;
      heredocs.push({ delimiter: word.delimiter, stripTabs });
      i = at + word.length - 1;
      wordStart = false;
      continue;
    }
    if (script && ch === '$' && text[i + 1] === '(') {
      const dollar = i;
      i = nestedEnd(() => substitutionEnd(text, dollar));
      if (i < 0) return -1;
      continue;
    }
    if (ch === "'") {
      i = text.indexOf("'", i + 1);
      if (i < 0) return -1;
      continue;
    }
    if (ch === '"') {
      i = closingDoubleQuote(text, i);
      if (i < 0) return -1;
      continue;
    }
    if (ch === '`' || (ch === '$' && (text[i + 1] === '{' || text[i + 1] === "'"))) {
      i = expansionEnd(text, i);
      if (i < 0) return -1;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return i;
  }
  return -1;
}

/** Index of the `}` closing the `${` whose brace is at `open`; bash counts no bare `{` inside, and skips quotes even within double quotes. */
export function closingBrace(text: string, open: number): number {
  for (let i = open + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '}') return i;
    if (ch === "'") {
      i = text.indexOf("'", i + 1);
      if (i < 0) return -1;
      continue;
    }
    if (ch === '"') {
      i = closingDoubleQuote(text, i);
      if (i < 0) return -1;
      continue;
    }
    i = expansionEnd(text, i);
    if (i < 0) return -1;
  }
  return -1;
}

/** The code bash 5.3 runs in the shell itself for a `${ cmd; }` or `${| cmd; }` whose text inside the braces is `body`, and its offset there. */
function braceCode(body: string): { readonly code: string; readonly at: number } | undefined {
  if (/^\s/.test(body)) return { code: body, at: 0 };
  return body.startsWith('|') ? { code: body.slice(1), at: 1 } : undefined;
}

/**
 * The texts bash decodes from the `$'...'` strings in `text` and expands again, where `again` holds: in an arithmetic
 * expansion (`$(( ))`, `$[ ]`) and in a `${...}`'s operands in double quotes or its unquoted subscript (`reexpandsAnsi`).
 * Undefined where one does not close or bash decodes it by locale.
 */
function reexpandedTexts(text: string, again: boolean): string[] | undefined {
  const texts: string[] = [];
  for (let k = again ? text.indexOf("$'") : -1; k >= 0; k = text.indexOf("$'", k + 2)) {
    const close = closingAnsiQuote(text, k + 1);
    const decoded = close < 0 ? undefined : ansiCText(text.slice(k + 2, close));
    if (decoded === undefined) return undefined;
    texts.push(decoded);
  }
  return texts;
}

/** Whether bash expands the `$'...'` strings inside a `${...}` again: in double quotes, and unquoted in a subscript. */
function reexpandsAnsi(body: string, quoted: boolean): boolean {
  return quoted || /^[#!]?[A-Za-z_]\w*\[/.test(body);
}

/** Index of the `]` closing the `$[` whose bracket is at `open`, nested brackets counted; -1 when unbalanced. */
function closingBracket(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '[') depth++;
    else if (text[i] === ']' && --depth === 0) return i;
  }
  return -1;
}

/** Index of the backtick closing the one at `open`; -1 when unbalanced. */
function closingBacktick(text: string, open: number): number {
  for (let i = open + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '`') return i;
  }
  return -1;
}

/** Whether the `$(` at `dollar`, closed at `end`, is arithmetic: bash reads `$((` as one only when its inner `(` closes right before the outer `)`. */
function isArithmetic(text: string, dollar: number, end: number): boolean {
  return text[dollar + 2] === '(' && closingParen(text, dollar + 2, false) === end - 1;
}

/** A backtick body as bash parses it: without the backslash before `$`, a backtick or a backslash, and in double quotes before `"`. */
function backtickBody(body: string, quoted: boolean): string {
  return body.replace(quoted ? /\\([$`\\"])/g : /\\([$`\\])/g, '$1');
}

/** How `substitutionsIn` reads its text. */
interface SubstitutionScan {
  /** The text is in double quotes, where a backtick body also loses the backslash before `"`. */
  readonly quoted?: boolean;
  /** Set for unquoted text, whose quotes quote: gets the body of each `<(` or `>(` and its offset. */
  readonly process?: (body: string, at: number) => void;
  /** Gets each span outside the substitutions where `$` is literal: an escape, and in unquoted text a `'...'` or `$'...'` string. */
  readonly inert?: (start: number, end: number) => void;
}

/**
 * Calls `sub` with the body of each `$()`, backtick and `${ cmd; }` substitution in `text`, arithmetic bodies and the decoded
 * text bash expands again (`reexpandedTexts`) searched too, and the body's offset in `text`, undefined for a body bash decodes
 * before it parses it (`backtickBody`); `fail` on an unbalanced one.
 */
function substitutionsIn(text: string, sub: (body: string, at: number | undefined) => void, fail: () => void, scan: SubstitutionScan = {}): void {
  const ansi = text.includes("$'");
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      scan.inert?.(i, Math.min(i + 2, text.length));
      i++;
      continue;
    }
    // the decoded text a `${...}` or `$[ ]` expands again is searched too; a `${ cmd; }` is code
    const brace = ch === '$' && text[i + 1] === '{';
    if (brace && /[\s|]/.test(text[i + 2] ?? '')) {
      const end = closingBrace(text, i + 1);
      if (end < 0) return fail();
      const code = braceCode(text.slice(i + 2, end))!;
      sub(code.code, i + 2 + code.at);
      i = end;
      continue;
    }
    // only text holding a `$'...'` is searched for the end of each expansion, which keeps a long run of them linear
    if ((brace || (ch === '$' && text[i + 1] === '[')) && ansi) {
      const end = brace ? closingBrace(text, i + 1) : closingBracket(text, i + 1);
      const body = text.slice(i + 2, end < 0 ? undefined : end);
      const again = reexpandedTexts(body, !brace || reexpandsAnsi(body, scan.process === undefined));
      if (again === undefined) return fail();
      for (const decoded of again) substitutionsIn(decoded, (inner) => sub(inner, undefined), fail, { quoted: true });
    }
    if (scan.process !== undefined && (ch === "'" || (ch === '$' && text[i + 1] === "'"))) {
      const end = ch === "'" ? text.indexOf("'", i + 1) : closingAnsiQuote(text, i + 1);
      if (end < 0) return fail();
      scan.inert?.(i, end + 1);
      i = end;
    } else if (scan.process !== undefined && ch === '"') {
      const end = closingDoubleQuote(text, i);
      if (end < 0) return fail();
      const inert = scan.inert;
      substitutionsIn(text.slice(i + 1, end), (body, at) => sub(body, at === undefined ? undefined : i + 1 + at), fail, {
        quoted: true,
        ...(inert === undefined ? {} : { inert: (start: number, stop: number) => inert(i + 1 + start, i + 1 + stop) }),
      });
      i = end;
    } else if (scan.process !== undefined && (ch === '<' || ch === '>') && text[i + 1] === '(') {
      const end = closingParen(text, i + 1, true);
      if (end < 0) return fail();
      scan.process(text.slice(i + 2, end), i + 2);
      i = end;
    } else if (ch === '$' && text[i + 1] === '(') {
      const end = substitutionEnd(text, i);
      if (end < 0) return fail();
      if (isArithmetic(text, i, end)) {
        const again = reexpandedTexts(text.slice(i + 3, end - 1), true);
        if (again === undefined) return fail();
        for (const decoded of again) substitutionsIn(decoded, (inner) => sub(inner, undefined), fail, { quoted: true });
        substitutionsIn(text.slice(i + 3, end - 1), (body, at) => sub(body, at === undefined ? undefined : i + 3 + at), fail, { quoted: scan.quoted === true });
      } else {
        sub(text.slice(i + 2, end), i + 2);
      }
      i = end;
    } else if (ch === '`') {
      const end = closingBacktick(text, i);
      if (end < 0) return fail();
      const body = text.slice(i + 1, end);
      const decoded = backtickBody(body, scan.quoted === true);
      sub(decoded, decoded === body ? i + 1 : undefined);
      i = end;
    }
  }
}

/** A heredoc delimiter word after quote removal, and whether any part of it was quoted; undefined for one the parse cannot read. */
function heredocDelimiter(text: string): { delimiter: string; quoted: boolean; length: number } | undefined {
  const blanks = /^[ \t]*/.exec(text)![0].length;
  let delimiter = '';
  let quoted = false;
  let i = blanks;
  for (; i < text.length && !/[\s;&|<>()]/.test(text[i]!); i++) {
    const ch = text[i]!;
    if (ch === '`' || (ch === '$' && /["'(]/.test(text[i + 1] ?? ''))) return undefined;
    if (ch === '\\') {
      quoted = true;
      delimiter += text[++i] ?? '';
    } else if (ch === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return undefined;
      quoted = true;
      delimiter += text.slice(i + 1, end);
      i = end;
    } else if (ch === '"') {
      let j = i + 1;
      for (; j < text.length && text[j] !== '"'; j++) {
        if (text[j] === '\\' && '$`"\\'.includes(text[j + 1] ?? '')) j++;
        delimiter += text[j];
      }
      if (j >= text.length) return undefined;
      quoted = true;
      i = j;
    } else {
      delimiter += ch;
    }
  }
  return i === blanks ? undefined : { delimiter, quoted, length: i };
}

/** The bash structure of `command`, for checks that need the targets of particular commands; see ShellStructure. A text longer than `maxLength` is unparsable. */
export function parseShellStructure(command: string, maxLength: number = MAX_COMMAND_LENGTH, depth = 0): ShellStructure {
  if (command.length > maxLength || depth > MAX_SHELL_DEPTH) {
    return { segments: [], redirects: [], loops: [], subshells: [], branches: [], inert: [], processSubstitutions: false, promptExpansions: false, unparsable: true };
  }
  const stops = nestingStops;
  const segments: ShellSegment[] = [];
  const structureRedirects: ShellRedirect[] = [];
  const inert: Array<readonly [number, number]> = [];
  let processSubstitutions = false;
  let promptExpansions = false;
  let unparsable = false;
  let assignments: ShellAssignment[] = [];
  let words: Array<string | undefined> = [];
  let rawWords: string[] = [];
  let templates: Array<readonly ShellPart[] | undefined> = [];
  let patterns: Array<string | undefined> = [];
  let offsets: number[] = [];
  // Each word's literal text, computed parts left out.
  let literals: string[] = [];
  let substitutions: ShellStructure[] = [];
  let redirects: ShellRedirect[] = [];
  // Whether `&&`, `||` or `|` runs the next command conditionally.
  let chained = false;
  // The operator the next command is guarded by (ShellSegment.guard), kept across blank lines and comments.
  let guard: '&&' | '||' | undefined;
  // Whether the last command ended was a simple command whose exit status is its own, so an `&&` or `||` after it guards.
  let guardable = false;
  // A `!` before the current command, which inverts its exit status.
  let negated = false;
  // A `|` or `|&` at this level feeds the next simple command (ShellSegment.pipesIn), kept across line breaks and comments.
  let pipedIn = false;
  // The current word's parts; undefined once a part is neither literal nor a plain variable.
  let parts: ShellPart[] | undefined = [];
  let ignoredSegment = false;
  // A `for` header assigns its variable each item of the list. Its first word is the variable, then `in` and the list up
  // to `;` or a newline, or `do`, which ends a header without a list.
  let forHeader: 'none' | 'variable' | 'afterVariable' | 'list' = 'none';
  type OpenLoop = Mutable<ShellLoop> & { items?: Array<readonly ShellPart[]>; patterns?: string[] };
  const loops: OpenLoop[] = [];
  const subshells: Array<Mutable<ShellRange>> = [];
  const branches: Array<Mutable<ShellRange>> = [];
  // The compound commands and subshells open here, innermost last: the word that closes each, the index of its first
  // segment, how many loops, subshells and branches opened before it, whether it runs exactly once where it stands,
  // whether its segments run once per walk (ShellSegment.sequential), an `if`'s open branch, the body inside an `elif`'s
  // branch, whether that `elif`'s condition is being read, and the loop or subshell it is.
  type Compound = {
    close: string;
    at: number;
    loops: number;
    subshells: number;
    branches: number;
    unconditional: boolean;
    sequential: boolean;
    branch?: Mutable<ShellRange>;
    body?: Mutable<ShellRange> | undefined;
    condition?: boolean;
    loop?: OpenLoop;
    subshell?: Mutable<ShellRange>;
  };
  const compounds: Compound[] = [];
  const sequentialHere = (): boolean => compounds.every((compound) => compound.sequential);
  // The compound command whose closing word the current command follows: its redirections are the rest of that command.
  let closed: Compound | undefined;
  // Whether the current command has a redirection, after which bash reads no reserved word.
  let redirected = false;
  // bash's `time -p`: the -p belongs to the keyword.
  let timed = false;
  // ShellSegment.line of the command being read.
  let line = 0;
  let value = '';
  // The current word as a pattern (ShellRedirect.pattern).
  let patternText = '';
  let computed = false;
  let pattern = false;
  // How far the word has come toward a brace expansion, which bash makes only of an unquoted `{`, then an unquoted `,`
  // or `..`, then `}`; any other braces are literal text.
  let brace: 'none' | 'open' | 'separated' = 'none';
  let inWord = false;
  let wordStart = 0;
  // The index of the last character read as unquoted literal text.
  let plainAt = -1;
  let redirectTarget = false;
  let redirectKind: ShellRedirect['kind'] = 'file';
  let redirectOperator = '';
  // `owner` is the substitutions of the command that read the heredoc, which its body's `$()` run with, and `into` its heredocs.
  const heredocs: Array<{ delimiter: string; stripTabs: boolean; quoted: boolean; operator: string; owner: ShellStructure[]; into: ShellHeredoc[] }> = [];
  let heredocBodies: ShellHeredoc[] = [];
  // The current word holds a name bash reads after brace expansion, which quoted name characters after it must not join.
  let bareName = false;

  // `at`: the body's offset in this text, where the body is that text as written
  const sub = (body: string, into: ShellStructure[] = substitutions, at?: number): ShellStructure => {
    const parsed = parseShellStructure(body, maxLength, depth + 1);
    if (parsed.unparsable) unparsable = true;
    if (parsed.promptExpansions) promptExpansions = true;
    if (at !== undefined) inert.push(...parsed.inert.map(([start, end]) => [at + start, at + end] as const));
    into.push(parsed);
    return parsed;
  };
  const failed = (): ShellStructure => ({ segments, redirects: structureRedirects, loops, subshells, branches, inert, processSubstitutions, promptExpansions, unparsable: true, ...(nestingStops !== stops ? { tooDeep: true as const } : {}) });
  /**
   * Notes text bash expands again (`ShellStructure.promptExpansions`) in `text`, which bash expands: a prompt expansion, or a
   * `$'...'` (`reexpandedTexts`) where `again` holds, or `text` holds a double quote, a subscript or arithmetic.
   */
  const notePrompt = (text: string, again: boolean): void => {
    if (text.includes('@P}') || (text.includes("$'") && (again || /["[]|\$\(\(/.test(text)))) promptExpansions = true;
  };
  const openCompound = (close: string, loop?: OpenLoop): void => {
    const subshell = close === ')' ? { start: segments.length, end: segments.length } : undefined;
    compounds.push({
      close,
      at: segments.length,
      loops: loops.length,
      subshells: subshells.length,
      branches: branches.length,
      unconditional: compounds.length === 0 && !chained,
      sequential: sequentialHere() && !chained,
      ...(loop === undefined ? {} : { loop }),
      ...(subshell === undefined ? {} : { subshell }),
    });
    if (loop !== undefined) loops.push(loop);
    if (subshell !== undefined) subshells.push(subshell);
    guard = undefined;
    pipedIn = false;
  };
  /** Ends the open branch of an `if`, and the body inside it. */
  const endBranch = (compound: Compound): void => {
    if (compound.branch !== undefined) compound.branch.end = segments.length;
    if (compound.body !== undefined) compound.body.end = segments.length;
    compound.body = undefined;
  };
  const closeCompound = (close: string): void => {
    const compound = compounds.pop();
    if (compound?.close !== close) unparsable = true;
    if (compound?.loop !== undefined) compound.loop.end = segments.length;
    if (compound?.subshell !== undefined) compound.subshell.end = segments.length;
    if (compound !== undefined) endBranch(compound);
    closed = compound;
  };
  /** Puts `segment`, the redirections of `compound`, before the compound command's first segment, where bash performs them. */
  const insertBefore = (compound: Compound, segment: ShellSegment): void => {
    segments.splice(compound.at, 0, segment);
    // `compound`'s own loops shift past the segment; a loop enclosing it keeps a start at `at`, so the segment repeats with that body.
    const shift = (index: number, inside: boolean): number => (index > compound.at || (index === compound.at && inside) ? index + 1 : index);
    loops.forEach((loop, k) => {
      const inside = k >= compound.loops;
      loop.start = shift(loop.start, inside);
      loop.end = shift(loop.end, inside);
      if (loop.header !== undefined) loop.header = shift(loop.header, inside);
    });
    subshells.forEach((subshell, k) => {
      const inside = k >= compound.subshells;
      subshell.start = shift(subshell.start, inside);
      subshell.end = shift(subshell.end, inside);
    });
    branches.forEach((branch, k) => {
      const inside = k >= compound.branches;
      branch.start = shift(branch.start, inside);
      branch.end = shift(branch.end, inside);
    });
  };
  /** The loop whose `for` header is being read. */
  const headerLoop = (): OpenLoop => compounds.at(-1)!.loop!;
  const fail = (): void => {
    unparsable = true;
  };
  /** Literal text of the current word; `live` for an unquoted character, which may be a pattern's. */
  const append = (text: string, live = false): void => {
    value += text;
    patternText += live ? text : text.replace(bareName ? PATTERN_SPECIAL_OR_NAME : PATTERN_SPECIAL, '\\$&');
    if (parts === undefined || text === '') return;
    const last = parts.at(-1);
    if (typeof last === 'string') parts[parts.length - 1] = last + text;
    else parts.push(text);
  };
  /** A variable reference; `bare` keeps `$NAME` unbraced in the pattern, for bash to read after brace expansion. */
  const reference = (variable: string, quoted: boolean, bare = false): void => {
    computed = true;
    patternText += bare ? `$${variable}` : `\${${variable}}`;
    if (bare) bareName = true;
    parts?.push({ variable, quoted });
  };
  /** A computed part that is not a plain variable. */
  const opaque = (): void => {
    computed = true;
    patternText += '$()';
    parts = undefined;
  };
  /** `$$`, the shell's process ID, a computed part the pattern keeps apart (`PROCESS_ID`). */
  const processId = (): void => {
    computed = true;
    patternText += PROCESS_ID;
    parts = undefined;
  };
  /** The variable a `${...}` from `open` to `close` names, when it holds nothing else. */
  const bracedName = (open: number, close: number): string | undefined => {
    const name = command.slice(open + 2, close);
    return VARIABLE_NAME.test(name) ? name : undefined;
  };
  // Arithmetic runs the `$()` in an array subscript of text it evaluates: a variable's value, as `$((x))` evaluates it, or
  // an operand of `let` or of a `[[` comparison. An unbalanced one never runs.
  const runsInArithmetic = (text: string): void => {
    if (/\$\(|`/.test(text)) substitutionsIn(text, (body) => sub(body), () => undefined);
  };
  /** Searches the text of an arithmetic expansion at `start` for substitutions, those of each `$'...'` it expands again included, and makes the word opaque. */
  const arithmeticText = (start: number, text: string, quoted: boolean): void => {
    notePrompt(text, true);
    const again = reexpandedTexts(text, true);
    if (again === undefined) fail();
    for (const decoded of again ?? []) substitutionsIn(decoded, (body) => sub(body, substitutions), fail, { quoted: true });
    substitutionsIn(text, (body, at) => sub(body, substitutions, at === undefined ? undefined : start + at), fail, { quoted });
    opaque();
  };
  /**
   * Handles the `$(` at `at`: a command substitution is parsed and becomes a part of the word, an arithmetic one is
   * searched and makes the word opaque; the closing index, or -1.
   */
  const dollarParen = (at: number, quoted: boolean): number => {
    const end = substitutionEnd(command, at);
    if (end < 0) return -1;
    if (isArithmetic(command, at, end)) {
      arithmeticText(at + 3, command.slice(at + 3, end - 1), quoted);
    } else {
      const body = command.slice(at + 2, end);
      const substitution = sub(body, substitutions, at + 2);
      computed = true;
      patternText += '$()';
      parts?.push({ substitution, body, quoted });
    }
    return end;
  };
  /** Handles the `$[` at `at`, arithmetic as `$((` is; the closing index, or -1 for none, which leaves the `$` literal. */
  const dollarBracket = (at: number, quoted: boolean): number => {
    const end = closingBracket(command, at + 1);
    if (end >= 0) arithmeticText(at + 2, command.slice(at + 2, end), quoted);
    return end;
  };
  /**
   * Handles the `${` at `at`: its word may hold substitutions, and unquoted its quotes quote and its process substitutions run,
   * while in double quotes both are literal text; a `${ cmd; }` or `${| cmd; }` is code bash 5.3 runs in the shell itself.
   * The closing index, or -1.
   */
  const dollarBrace = (at: number, quoted: boolean): number => {
    const end = closingBrace(command, at + 1);
    if (end < 0) return end;
    const body = command.slice(at + 2, end);
    const code = braceCode(body);
    if (code !== undefined) {
      sub(code.code, substitutions, at + 2 + code.at);
      return end;
    }
    const again = reexpandedTexts(body, reexpandsAnsi(body, quoted));
    if (again === undefined) fail();
    for (const text of again ?? []) substitutionsIn(text, (inner) => sub(inner, substitutions), fail, { quoted: true });
    notePrompt(command.slice(at, end + 1), quoted);
    const unquoted: SubstitutionScan = {
      inert: (start, stop) => inert.push([at + 2 + start, at + 2 + stop]),
      process: (body, start) => {
        processSubstitutions = true;
        sub(body, substitutions, at + 2 + start);
      },
    };
    substitutionsIn(command.slice(at + 2, end), (body, start) => sub(body, substitutions, start === undefined ? undefined : at + 2 + start), fail, quoted ? { quoted } : unquoted);
    return end;
  };
  const endWord = (end: number): void => {
    if (!inWord) return;
    inWord = false;
    const raw = command.slice(wordStart, end);
    // `~user` names another user's home, which the text does not give.
    const expands = (pattern && !['[', ']', '[[', ']]'].includes(raw)) || /^~[^/]/.test(raw);
    const literal = value;
    const word = computed || expands || literal.includes(COMPUTED_TEXT) ? undefined : literal;
    const template = computed && !expands && !literal.includes(COMPUTED_TEXT) ? parts : undefined;
    const fullPattern = patternText;
    const wordPattern = word === undefined && template === undefined ? patternText : undefined;
    value = '';
    patternText = '';
    computed = false;
    pattern = false;
    brace = 'none';
    bareName = false;
    parts = [];
    if (redirectTarget) {
      redirectTarget = false;
      redirects.push({ kind: redirectKind, operator: redirectOperator, word, raw, offset: wordStart, template, pattern: wordPattern });
      return;
    }
    if (forHeader === 'variable') {
      forHeader = 'afterVariable';
      if (VARIABLE_NAME.test(raw)) {
        assignments.push({ name: raw, value: undefined, offset: wordStart, append: false });
        headerLoop().variable = raw;
      }
      return;
    }
    if (forHeader === 'afterVariable') {
      if (raw === 'in') {
        forHeader = 'list';
        headerLoop().items = [];
      } else if (raw === 'do') {
        endSegment(end);
      } else {
        unparsable = true;
      }
      return;
    }
    if (forHeader === 'list') {
      const loop = headerLoop();
      const item = word === undefined ? template : [word];
      loop.list = [loop.list?.[0] ?? wordStart, end];
      (loop.patterns ??= []).push(fullPattern);
      if (item === undefined) delete loop.items;
      else loop.items?.push(item);
      return;
    }
    if (ignoredSegment) return;
    if (words.length === 0 && ASSIGNMENT.test(raw)) {
      const eq = raw.indexOf('=');
      const append = raw[eq - 1] === '+';
      const name = raw.slice(0, append ? eq - 1 : eq);
      // The name and `=` are unquoted literal text, so they begin the first part.
      const [head, ...rest] = template ?? [];
      const valueTemplate = template === undefined ? undefined : [(head as string).slice(eq + 1), ...rest].filter((part) => part !== '');
      assignments.push({
        name,
        value: word === undefined ? undefined : word.slice(word.indexOf('=') + 1),
        raw: raw.slice(eq + 1),
        offset: wordStart,
        append,
        ...(valueTemplate === undefined ? {} : { template: valueTemplate }),
      });
      runsInArithmetic(literal);
      return;
    }
    const head = words[0];
    // A computed part may give the operand's name.
    if (head === 'let' || (head !== undefined && DECLARATION_BUILTINS.has(head) && (word === undefined || DECLARED.test(literal)))) runsInArithmetic(literal);
    if (head === '[[' && word !== undefined && ARITHMETIC_TEST.test(word)) runsInArithmetic(literals.at(-1) ?? '');
    else if (head === '[[' && ARITHMETIC_TEST.test(words.at(-1) ?? '')) runsInArithmetic(literal);
    if (words.length === 0 && assignments.length === 0 && !redirected && word !== undefined && raw === word) {
      if (timed && word === '-p') {
        timed = false;
        return;
      }
      timed = word === 'time';
      if (COMPOUND_CLOSE.has(word)) {
        closeCompound(word);
        return;
      }
      // A reserved word right after a closing word starts the next command, as `else` does after `done`.
      if (RESERVED_SKIP.has(word) || word === 'for') {
        closed = undefined;
        guard = undefined;
      }
      if (word === '!') negated = true;
      // An `if`'s condition runs once; a branch starts at its `then` and at each `elif` and `else`, and the body after an
      // `elif`'s condition is a branch inside that one, since the condition may fail.
      const opened = compounds.at(-1);
      if (opened?.close === 'fi' && (word === 'elif' || word === 'else')) {
        endBranch(opened);
        opened.branch = { start: segments.length, end: segments.length };
        opened.condition = word === 'elif';
        branches.push(opened.branch);
      } else if (opened?.close === 'fi' && word === 'then' && (opened.branch === undefined || opened.condition === true)) {
        const branch = { start: segments.length, end: segments.length };
        if (opened.branch === undefined) opened.branch = branch;
        else opened.body = branch;
        opened.condition = false;
        branches.push(branch);
      }
      const close = COMPOUND_CLOSER.get(word);
      // A `for` loop's repeated part starts after its header, where endSegment moves `start`.
      if (close !== undefined) openCompound(close, close === 'done' ? { start: segments.length, end: segments.length } : undefined);
      if (RESERVED_SKIP.has(word)) return;
      if (RESERVED_UNPARSABLE.has(word)) {
        unparsable = true;
        ignoredSegment = true;
        return;
      }
      if (word === 'for') {
        ignoredSegment = true;
        forHeader = 'variable';
        return;
      }
    }
    words.push(word);
    rawWords.push(raw);
    templates.push(template);
    patterns.push(wordPattern);
    offsets.push(wordStart);
    literals.push(literal);
  };
  /** Ends the current command, `detached` when it is piped or put in the background, `piped` when a pipe takes its output. */
  const endSegment = (end: number, detached = false, piped = false): void => {
    endWord(end);
    if (redirectTarget) unparsable = true;
    if (closed !== undefined && (words.length > 0 || assignments.length > 0)) unparsable = true;
    // An ignored `for` header still runs the substitutions in its list and assigns its variable; a heredoc whose body is
    // still to come may add substitutions.
    const kept =
      (!ignoredSegment && words.length > 0) || assignments.length > 0 || substitutions.length > 0 || heredocs.some((doc) => !doc.quoted && doc.owner === substitutions);
    if (!kept) structureRedirects.push(...redirects);
    // A piped or backgrounded compound command may run in a subshell, so none of its segments runs once in this shell.
    if (closed !== undefined && detached) {
      for (let k = closed.at; k < segments.length; k++) segments[k] = { ...segments[k]!, sequential: false, pipesOut: segments[k]!.pipesOut || piped };
    }
    // A blank line or a comment ends nothing, so an `&&` before it still guards the command after it.
    const ended = kept || closed !== undefined || redirected || ignoredSegment;
    if (kept) {
      const ignored = ignoredSegment;
      const guarded = closed === undefined ? guard : undefined;
      const segment: ShellSegment = {
        assignments,
        words: ignored ? [] : words,
        rawWords: ignored ? [] : rawWords,
        templates: ignored ? [] : templates,
        patterns: ignored ? [] : patterns,
        offsets: ignored ? [] : offsets,
        substitutions,
        redirects,
        heredocs: heredocBodies,
        pipesIn: pipedIn && closed === undefined,
        pipesOut: piped,
        unconditional: (closed === undefined ? compounds.length === 0 && !chained : closed.unconditional) && !detached,
        ...(guarded === undefined ? {} : { guard: guarded }),
        sequential: closed === undefined && sequentialHere() && !detached && (!chained || guarded !== undefined),
        line,
      };
      if (closed === undefined) segments.push(segment);
      else insertBefore(closed, segment);
      chained = false;
    }
    if (ended) {
      guardable = kept && closed === undefined && !ignoredSegment && !negated;
      guard = undefined;
      negated = false;
      pipedIn = false;
    }
    if (forHeader !== 'none') {
      const loop = headerLoop();
      if (kept) loop.header = segments.length - 1;
      loop.start = segments.length;
    }
    closed = undefined;
    redirected = false;
    assignments = [];
    words = [];
    rawWords = [];
    templates = [];
    patterns = [];
    offsets = [];
    literals = [];
    substitutions = [];
    redirects = [];
    heredocBodies = [];
    ignoredSegment = false;
    forHeader = 'none';
    timed = false;
  };
  const startWord = (at: number): void => {
    if (!inWord) {
      inWord = true;
      wordStart = at;
    }
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === '\n') {
      endWord(i);
      // A heredoc body starts on the next line and ends at its delimiter line; it is data for the command that read it.
      for (const doc of heredocs.splice(0)) {
        let found = false;
        const bodyStart = i + 1;
        while (i < command.length - 1) {
          const lineStart = i + 1;
          const lineEnd = command.indexOf('\n', i + 1);
          const line = command.slice(i + 1, lineEnd < 0 ? command.length : lineEnd).replace(/\r$/, '');
          i = lineEnd < 0 ? command.length : lineEnd;
          if ((doc.stripTabs ? line.replace(/^\t+/, '') : line) === doc.delimiter) {
            found = true;
            doc.into.push({ body: command.slice(bodyStart, lineStart), offset: bodyStart, quoted: doc.quoted, operator: doc.operator });
            if (doc.quoted) inert.push([bodyStart, lineStart]);
            break;
          }
          // An unquoted delimiter leaves `$()` and backticks in the body running.
          if (!doc.quoted) {
            notePrompt(line, true);
            substitutionsIn(line, (body, at) => sub(body, doc.owner, at === undefined ? undefined : lineStart + at), fail, {
              inert: (start, end) => inert.push([lineStart + start, lineStart + end]),
            });
          }
        }
        if (!found) unparsable = true;
      }
      endSegment(i);
      if (compounds.length === 0 && !chained) line++;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      endWord(i);
      continue;
    }
    if (ch === '#' && !inWord) {
      const found = command.indexOf('\n', i);
      const end = found < 0 ? command.length : found;
      inert.push([i, end]);
      i = end - 1;
      continue;
    }
    if (ch === '\\') {
      if (command[i + 1] === '\n') {
        i++;
        continue;
      }
      startWord(i);
      inert.push([i, Math.min(i + 2, command.length)]);
      if (i + 1 < command.length) append(command[++i]!);
      continue;
    }
    if (ch === "'") {
      startWord(i);
      const end = command.indexOf("'", i + 1);
      if (end < 0) return failed();
      inert.push([i, end + 1]);
      append(command.slice(i + 1, end));
      i = end;
      continue;
    }
    if (ch === '"') {
      startWord(i);
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j++) {
        const c = command[j]!;
        if (c === '\\' && j + 1 < command.length) {
          const next = command[j + 1]!;
          inert.push([j, j + 2]);
          append('$`"\\\n'.includes(next) ? next : `\\${next}`);
          j++;
        } else if (c === '`') {
          const end = closingBacktick(command, j);
          if (end < 0) return failed();
          const body = command.slice(j + 1, end);
          const decoded = backtickBody(body, true);
          sub(decoded, substitutions, decoded === body ? j + 1 : undefined);
          opaque();
          j = end;
        } else if (c === '$' && command[j + 1] === '[' && closingBracket(command, j + 1) >= 0) {
          j = dollarBracket(j, true);
        } else if (c === '$' && /[A-Za-z_{(0-9?@*#!$-]/.test(command[j + 1] ?? '')) {
          if (command[j + 1] === '(') {
            const end = dollarParen(j, true);
            if (end < 0) return failed();
            j = end;
          } else if (command[j + 1] === '{') {
            const end = dollarBrace(j, true);
            if (end < 0) return failed();
            const name = bracedName(j, end);
            if (name === undefined) opaque();
            else reference(name, true);
            j = end;
          } else {
            NAME_AT.lastIndex = j + 1;
            const name = NAME_AT.exec(command)?.[0];
            if (name === undefined) {
              // a special or positional parameter is one character (`"$1"`, `"$@"`)
              if (command[j + 1] === '$') processId();
              else opaque();
              j++;
            } else {
              reference(name, true);
              j += name.length;
            }
          }
        } else {
          append(c);
        }
      }
      if (j >= command.length) return failed();
      i = j;
      continue;
    }
    if (ch === '`') {
      startWord(i);
      const end = closingBacktick(command, i);
      if (end < 0) return failed();
      const body = command.slice(i + 1, end);
      const decoded = backtickBody(body, false);
      sub(decoded, substitutions, decoded === body ? i + 1 : undefined);
      opaque();
      i = end;
      continue;
    }
    if (ch === '$') {
      const next = command[i + 1] ?? '';
      if (next === '(') {
        startWord(i);
        const end = dollarParen(i, false);
        if (end < 0) return failed();
        i = end;
        continue;
      }
      if (next === '[' && closingBracket(command, i + 1) >= 0) {
        startWord(i);
        i = dollarBracket(i, false);
        continue;
      }
      if (next === '{') {
        startWord(i);
        const end = dollarBrace(i, false);
        if (end < 0) return failed();
        const name = bracedName(i, end);
        if (name === undefined) opaque();
        else reference(name, false);
        i = end;
        continue;
      }
      if (next === "'") {
        startWord(i);
        const end = closingAnsiQuote(command, i + 1);
        if (end < 0) return failed();
        inert.push([i, end + 1]);
        const decoded = ansiCText(command.slice(i + 2, end));
        if (decoded === undefined) opaque();
        else append(decoded);
        i = end;
        continue;
      }
      // `$"..."` is a translatable string; with no translation it is the double-quoted text.
      if (next === '"') {
        startWord(i);
        continue;
      }
      if (/[A-Za-z_0-9?@*#!$-]/.test(next)) {
        startWord(i);
        const start = ++i;
        while (/[A-Za-z_0-9]/.test(command[i + 1] ?? '') && /[A-Za-z_]/.test(next)) i++;
        const name = command.slice(start, i + 1);
        if (next === '$') processId();
        else if (!/[A-Za-z_]/.test(next)) opaque();
        // a brace right after the name may give it more characters (`$HO{ME,X}`)
        else reference(name, false, command[i + 1] === '{');
        continue;
      }
      startWord(i);
      // brace expansion may put a name after it (`{$,x}HOME`)
      append(ch, true);
      bareName = true;
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&') {
      // `&>` and `&>>` redirect both streams; every other `&` ends a command.
      if (ch === '&' && command[i + 1] === '>') {
        endWord(i);
        const start = i;
        i += command[i + 2] === '>' ? 2 : 1;
        redirectTarget = true;
        redirectKind = 'file';
        redirectOperator = command.slice(start, i + 1);
        redirected = true;
        continue;
      }
      const list = command[i + 1] === ch && ch !== ';';
      const pipe = ch === '|' && !list;
      // A piped or backgrounded command may run in a subshell, and the command after `&&`, `||` or `|` may not run.
      endSegment(i, pipe || (ch === '&' && !list), pipe);
      if (pipe) pipedIn = true;
      if (pipe || list) chained = true;
      guard = list && guardable ? (ch === '&' ? '&&' : '||') : undefined;
      if (list || (ch === '|' && command[i + 1] === '&')) i++;
      continue;
    }
    if (ch === '(' && inWord && /^[A-Za-z_][A-Za-z0-9_]*\+?=$/.test(command.slice(wordStart, i))) {
      // An array assignment: its elements are data, but the substitutions among them run.
      const end = closingParen(command, i, true);
      if (end < 0) return failed();
      const elements = parseShellStructure(command.slice(i + 1, end), maxLength, depth + 1);
      if (elements.unparsable) unparsable = true;
      if (elements.processSubstitutions) processSubstitutions = true;
      if (elements.promptExpansions) promptExpansions = true;
      inert.push(...elements.inert.map(([start, stop]) => [i + 1 + start, i + 1 + stop] as const));
      for (const element of elements.segments) substitutions.push(...element.substitutions);
      opaque();
      i = end;
      continue;
    }
    if (ch === '(' || ch === ')') {
      if (ch === '(' && (inWord || words.length > 0)) {
        // `name()` defines a function, `a(b` is not shell: neither is followed.
        unparsable = true;
      }
      endSegment(i);
      if (ch === '(') openCompound(')');
      else closeCompound(')');
      continue;
    }
    if (ch === '<' || ch === '>') {
      // A process substitution runs its body: parsed like `$()`. After a redirect it is the redirect's target, else a computed word.
      if (command[i + 1] === '(') {
        endWord(i);
        const end = closingParen(command, i + 1, true);
        if (end < 0) return failed();
        processSubstitutions = true;
        sub(command.slice(i + 2, end), substitutions, i + 2);
        if (redirectTarget) {
          redirectTarget = false;
        } else {
          startWord(i);
          opaque();
        }
        i = end;
        continue;
      }
      // A file descriptor number written right before the operator belongs to it, not to the words.
      let descriptor = '';
      if (inWord && !computed && /^\d+$/.test(value) && command.slice(wordStart, i) === value) {
        descriptor = value;
        inWord = false;
        value = '';
        patternText = '';
        parts = [];
      } else {
        endWord(i);
      }
      redirected = true;
      const start = i;
      if (ch === '<' && command[i + 1] === '<' && command[i + 2] === '<') {
        i += 2;
        redirectTarget = true;
        redirectKind = 'string';
        redirectOperator = `${descriptor}<<<`;
        continue;
      }
      if (ch === '<' && command[i + 1] === '<') {
        const stripTabs = command[i + 2] === '-';
        i += stripTabs ? 2 : 1;
        const word = heredocDelimiter(command.slice(i + 1));
        if (!word) return failed();
        heredocs.push({ delimiter: word.delimiter, stripTabs, quoted: word.quoted, operator: `${descriptor}<<${stripTabs ? '-' : ''}`, owner: substitutions, into: heredocBodies });
        i += word.length;
        continue;
      }
      while (command[i + 1] === '>' || command[i + 1] === '|' || command[i + 1] === '&' || command[i + 1] === '<') i++;
      redirectTarget = true;
      redirectKind = 'file';
      redirectOperator = `${descriptor}${command.slice(start, i + 1)}`;
      continue;
    }
    if (ch === '~') {
      // bash expands a `~` that starts a word, or follows an assignment word's first `=` or an unquoted `:` in it; its
      // prefix runs to `/`, the word's end, or there `:`, and a longer one names another user's home.
      const before = inWord ? command.slice(wordStart, i) : '';
      const assigned = ASSIGNMENT.exec(before)?.[0];
      const assigning = assigned !== undefined && (assigned === before || (command[i - 1] === ':' && plainAt === i - 1));
      if (!inWord || assigning) {
        startWord(i);
        const dirstack = (assigning ? /^~([+-]?\d+|[+-])(?=[\s/:;&|()<>]|$)/ : /^~([+-]?\d+|[+-])(?=[\s/;&|()<>]|$)/).exec(command.slice(i, i + 24));
        if (/^(?:[\s/;&|()<>]|$)/.test(command[i + 1] ?? '') || (assigning && command[i + 1] === ':')) {
          computed = true;
          patternText += '~';
          parts?.push({ tilde: true });
        } else if (dirstack !== null) {
          // the shell's folder, its previous one, or a directory stack entry
          computed = true;
          parts = undefined;
          patternText += `\${${dirstack[1] === '+' ? 'PWD' : dirstack[1] === '-' ? 'OLDPWD' : 'DIRSTACK'}}`;
          value += dirstack[0];
          i += dirstack[0].length - 1;
        } else {
          opaque();
          append(ch);
        }
        continue;
      }
    }
    startWord(i);
    if (GLOB_CHARS.includes(ch)) pattern = true;
    if (ch === '{' && brace === 'none') brace = 'open';
    else if (brace === 'open' && (ch === ',' || (ch === '.' && plainAt === i - 1 && command[i - 1] === '.'))) brace = 'separated';
    else if (ch === '}' && brace === 'separated') pattern = true;
    plainAt = i;
    append(ch, true);
  }
  endSegment(command.length);
  if (heredocs.length > 0 || compounds.length > 0) unparsable = true;
  return { segments, redirects: structureRedirects, loops, subshells, branches, inert, processSubstitutions, promptExpansions, unparsable, ...(nestingStops !== stops ? { tooDeep: true as const } : {}) };
}
