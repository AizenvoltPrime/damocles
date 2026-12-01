// Which walkers follow the links below a folder they walk, by command and option (docs/link-index.md "Walkers that follow links").
import type { ShellKind } from './readonly-shell';

type Words = ReadonlyArray<string | undefined>;
type Rule = (args: Words, platform: NodeJS.Platform) => boolean;

/** The words before `--`, where an option may stand. */
function optionWords(args: Words): Words {
  const end = args.indexOf('--');
  return end < 0 ? args : args.slice(0, end);
}

/** A short option word (`-rL`) holding one of `letters`, a value it takes counting too. */
function short(args: Words, letters: string): boolean {
  return optionWords(args).some((word) => word !== undefined && /^-[^-]/.test(word) && [...word.slice(1)].some((letter) => letters.includes(letter)));
}

/** A program's long options, by name without `--`; `prefixes`: it takes an unambiguous prefix of one, as getopt_long and argp do. */
interface LongOptions {
  readonly names: ReadonlySet<string>;
  readonly prefixes: boolean;
  /** rsync's `--no-OPTION`, which turns any option off. */
  readonly negates?: boolean;
}

// Each list is every long option the program's --help printed: Git for Windows' GNU grep 3.0, coreutils 8.32, tar 1.35,
// diffutils 3.12, ripgrep 14.1.1 and fd 10.3.0, and WSL Ubuntu 24.04's grep 3.11, coreutils 9.4, tar 1.35, diffutils 3.10 and rsync 3.2.7;
// diff's `--GTYPE-group-format` and `--LTYPE-line-format` as its manual names each.
const options = (names: string, prefixes = true, negates = false): LongOptions => ({ names: new Set(names.split(/\s+/)), prefixes, negates });
const GREP = options(`after-context basic-regexp before-context binary binary-files byte-offset color colour context count dereference-recursive
  devices directories exclude exclude-dir exclude-from extended-regexp file files-with-matches files-without-match fixed-strings group-separator help
  ignore-case include initial-tab invert-match label line-buffered line-number line-regexp max-count no-filename no-group-separator no-ignore-case
  no-messages null null-data only-matching perl-regexp quiet recursive regexp silent text unix-byte-offsets version with-filename word-regexp`);
const CP = options(`archive attributes-only backup context copy-contents debug dereference force help interactive link no-clobber no-dereference
  no-preserve no-target-directory one-file-system parents preserve recursive reflink remove-destination sparse strip-trailing-slashes suffix
  symbolic-link target-directory update verbose version`);
const TAR = options(`absolute-names acls add-file after-date anchored append atime-preserve auto-compress backup block-number blocking-factor bzip2
  catenate check-device check-links checkpoint checkpoint-action clamp-mtime compare compress concatenate confirmation create
  delay-directory-restore delete dereference diff directory exclude exclude-backups exclude-caches exclude-caches-all exclude-caches-under
  exclude-from exclude-ignore exclude-ignore-recursive exclude-tag exclude-tag-all exclude-tag-under exclude-vcs exclude-vcs-ignores extract file
  files-from force-local format full-time get group group-map gunzip gzip hard-dereference help hole-detection ignore-case ignore-command-error
  ignore-failed-read ignore-zeros incremental index-file info-script interactive keep-directory-symlink keep-newer-files keep-old-files label level
  list listed-incremental lzip lzma lzop mode mtime multi-volume new-volume-script newer newer-mtime no-acls no-anchored no-auto-compress
  no-check-device no-delay-directory-restore no-ignore-case no-ignore-command-error no-null no-overwrite-dir no-quote-chars no-recursion
  no-same-owner no-same-permissions no-seek no-selinux no-unquote no-verbatim-files-from no-wildcards no-wildcards-match-slash no-xattrs null
  numeric-owner occurrence old-archive one-file-system one-top-level overwrite overwrite-dir owner owner-map pax-option portability posix
  preserve-order preserve-permissions quote-chars quoting-style read-full-records record-size recursion recursive-unlink remove-files restrict
  rmt-command rsh-command same-order same-owner same-permissions seek selinux show-defaults show-omitted-dirs show-snapshot-field-ranges
  show-stored-names show-transformed-names skip-old-files sort sparse sparse-version starting-file strip-components suffix tape-length test-label
  to-command to-stdout totals touch transform uncompress ungzip unlink-first unquote update usage use-compress-program utc verbatim-files-from
  verbose verify version volno-file warning wildcards wildcards-match-slash xattrs xattrs-exclude xattrs-include xform xz zstd`);
const DU = options(`all apparent-size block-size bytes count-links dereference dereference-args exclude exclude-from files0-from help human-readable
  inodes max-depth no-dereference null one-file-system separate-dirs si summarize threshold time time-style total version`);
const LS = options(`all almost-all append-exe author block-size classify color context dereference dereference-command-line
  dereference-command-line-symlink-to-dir directory dired escape file-type format full-time group-directories-first help hide hide-control-chars
  human-readable hyperlink ignore ignore-backups indicator-style inode kibibytes literal no-group numeric-uid-gid quote-name quoting-style
  recursive reverse show-control-chars si size sort tabsize time time-style version width zero`);
const DIFF = options(`binary brief changed-group-format color context ed exclude exclude-from expand-tabs from-file help horizon-lines ifdef
  ignore-all-space ignore-blank-lines ignore-case ignore-file-name-case ignore-matching-lines ignore-space-change ignore-tab-expansion
  ignore-trailing-space initial-tab label left-column line-format minimal new-file new-group-format new-line-format no-dereference
  no-ignore-file-name-case normal old-group-format old-line-format paginate palette rcs recursive report-identical-files show-c-function
  show-function-line side-by-side speed-large-files starting-file strip-trailing-cr suppress-blank-empty suppress-common-lines tabsize text to-file
  unchanged-group-format unchanged-line-format unidirectional-new-file unified version width`);
// popt and ripgrep's and fd's parsers take whole names only (run: rsync 3.2.7 refused `--copy-l`, rg `--fol`, fd `--fol`)
const RSYNC = options(`acls address append append-verify archive atimes backup backup-dir block-size blocking-io bwlimit cc checksum
  checksum-choice checksum-seed chmod chown compare-dest compress compress-choice compress-level contimeout copy-as copy-dest copy-devices
  copy-dirlinks copy-links copy-unsafe-links crtimes cvs-exclude daemon debug del delay-updates delete delete-after delete-before delete-delay
  delete-during delete-excluded delete-missing-args devices dirs dry-run early-input exclude exclude-from executability existing fake-super
  files-from filter force from0 fsync fuzzy group groupmap hard-links help human-readable iconv ignore-errors ignore-existing ignore-missing-args
  ignore-times include include-from info inplace ipv4 ipv6 itemize-changes keep-dirlinks link-dest links list-only log-file log-file-format
  max-alloc max-delete max-size min-size mkpath modify-window munge-links no-implied-dirs no-motd numeric-ids old-args old-d old-dirs
  omit-dir-times omit-link-times one-file-system only-write-batch open-noatime out-format outbuf owner partial partial-dir password-file perms port
  preallocate progress protocol prune-empty-dirs quiet read-batch recursive relative remote-option remove-source-files rsh rsync-path safe-links
  secluded-args size-only skip-compress sockopts sparse specials stats stderr stop-after stop-at suffix super temp-dir timeout times trust-sender
  update usermap verbose version whole-file write-batch write-devices xattrs zc zl`, false, true);
const RG = options(`after-context auto-hybrid-regex before-context binary block-buffered byte-offset case-sensitive color colors column context
  context-separator count count-matches crlf debug dfa-size-limit encoding engine field-context-separator field-match-separator file files
  files-with-matches files-without-match fixed-strings follow generate glob glob-case-insensitive heading help hidden hostname-bin hyperlink-format
  iglob ignore ignore-case ignore-dot ignore-exclude ignore-file ignore-file-case-insensitive ignore-files ignore-global ignore-messages
  ignore-parent ignore-vcs include-zero invert-match json line-buffered line-number line-regexp max-columns max-columns-preview max-count max-depth
  max-filesize maxdepth messages mmap multiline multiline-dotall no-auto-hybrid-regex no-binary no-block-buffered no-byte-offset no-column
  no-config no-context-separator no-crlf no-encoding no-filename no-fixed-strings no-follow no-glob-case-insensitive no-heading no-hidden no-ignore
  no-ignore-dot no-ignore-exclude no-ignore-file-case-insensitive no-ignore-files no-ignore-global no-ignore-messages no-ignore-parent
  no-ignore-vcs no-include-zero no-invert-match no-json no-line-buffered no-line-number no-max-columns-preview no-messages no-mmap no-multiline
  no-multiline-dotall no-one-file-system no-pcre2 no-pcre2-unicode no-pre no-require-git no-search-zip no-sort-files no-stats no-text no-trim
  no-unicode null null-data one-file-system only-matching passthrough passthru path-separator pcre2 pcre2-unicode pcre2-version pre pre-glob
  pretty print0 quiet regex-size-limit regexp replace require-git search-zip smart-case sort sort-files sortr stats stop-on-nonmatch text threads
  trace trim type type-add type-clear type-list type-not unicode unrestricted version vimgrep with-filename word-regexp`, false);
const FD = options(`absolute-path and base-directory batch-size case-sensitive change-newer-than change-older-than changed-after changed-before
  changed-within color exact-depth exclude exec exec-batch extension fixed-strings follow format full-path glob has-results help hidden hyperlink
  ignore ignore-case ignore-file ignore-vcs list-details max-depth max-results min-depth newer no-follow no-hidden no-ignore no-ignore-parent
  no-ignore-vcs no-require-git older one-file-system path-separator print0 prune quiet regex relative-path require-git search-path show-errors size
  strip-cwd-prefix threads type unrestricted version`, false);

/** The options a `--name` or `--name=value` word may be: the one of that name, else each it is a prefix of where the program takes one; empty where it knows none; undefined for a word that is no long option. */
function meanings(word: string, known: LongOptions): readonly string[] | undefined {
  if (!word.startsWith('--') || word === '--') return undefined;
  const name = word.slice(2).split('=')[0]!;
  if (known.names.has(name)) return [name];
  if (known.negates === true && /^no-./.test(name)) return [name];
  return known.prefixes && name !== '' ? [...known.names].filter((option) => option.startsWith(name)) : [];
}

/** Whether a long option word may be one of `names`, or is one the program does not know, which may be any. */
function long(args: Words, known: LongOptions, ...names: string[]): boolean {
  return optionWords(args).some((word) => {
    const found = word === undefined ? undefined : meanings(word, known);
    return found !== undefined && (found.length === 0 || found.some((option) => names.includes(option)));
  });
}

/** Whether a long option word is certainly `name`: by its name, or as the only option it is a prefix of. */
function certainly(args: Words, known: LongOptions, name: string): boolean {
  return optionWords(args).some((word) => {
    const found = word === undefined ? undefined : meanings(word, known);
    return found?.length === 1 && found[0] === name;
  });
}

/** A Windows program's switch (`/XJ`), in any case. */
function windowsSwitch(args: Words, name: string): boolean {
  return args.some((word) => word?.toLowerCase() === name);
}

const always: Rule = () => true;
const never: Rule = () => false;
// On Windows Git for Windows' cp, mv and ln copy a link's target where they would make a link, and git enters a junction.
const onWindows: Rule = (_args, platform) => platform === 'win32';

const rg: Rule = (args) => {
  let follows = false;
  for (const word of optionWords(args)) {
    if (word !== undefined && meanings(word, RG)?.length === 0) return true;
    if (word === '--follow' || (word !== undefined && /^-[^-]*L/.test(word))) follows = true;
    else if (word === '--no-follow') follows = false;
  }
  return follows;
};

// bsdtar takes an unambiguous prefix too; read with GNU tar's options, one only bsdtar has follows
const gnuTar: Rule = (args) => short(args, 'hL') || long(args, TAR, 'dereference') || (args[0] !== undefined && !args[0].startsWith('-') && /[hL]/.test(args[0]));

const BASH_RULES: ReadonlyMap<string, Rule> = new Map<string, Rule>([
  ['rg', rg],
  // -r follows a link only where the command line names it, which the check resolves already
  ...['grep', 'egrep', 'fgrep'].map((name): [string, Rule] => [name, (args) => short(args, 'R') || long(args, GREP, 'dereference-recursive')]),
  ['find', (args) => args.some((word) => word === '-L' || word === '-follow')],
  ...['fd', 'fdfind'].map((name): [string, Rule] => [name, (args) => short(args, 'L') || long(args, FD, 'follow')]),
  ['cp', (args, platform) => platform === 'win32' || short(args, 'L') || long(args, CP, 'dereference')],
  ...['mv', 'ln'].map((name): [string, Rule] => [name, onWindows]),
  // GNU tar; Windows' own tar.exe is bsdtar, which copies what a junction holds unasked
  ['tar', (args, platform) => gnuTar(args, platform)],
  ['bsdtar', (args, platform) => platform === 'win32' || gnuTar(args, platform)],
  ['rsync', (args) => short(args, 'LkK') || long(args, RSYNC, 'copy-links', 'copy-dirlinks', 'keep-dirlinks', 'copy-unsafe-links')],
  ['du', (args) => short(args, 'L') || long(args, DU, 'dereference')],
  ...['ls', 'vdir'].map((name): [string, Rule] => [name, (args) => short(args, 'L') || long(args, LS, 'dereference')]),
  // cmd's dir enters every link with /s
  ['dir', (args, platform) => short(args, 'L') || long(args, LS, 'dereference') || (platform === 'win32' && windowsSwitch(args, '/s'))],
  // Windows' tree.com follows every link
  ['tree', (args, platform) => platform === 'win32' || short(args, 'l')],
  ['diff', (args) => !certainly(args, DIFF, 'no-dereference')],
  // Git for Windows enters a junction, never a symbolic link; the index tells neither apart
  ['git', onWindows],
  ['robocopy', (args) => !(windowsSwitch(args, '/xj') || (windowsSwitch(args, '/xjd') && windowsSwitch(args, '/xjf')))],
  ['xcopy', (args) => !windowsSwitch(args, '/b')],
  // commands that walk no folder
  ...['echo', 'printf', 'expr', 'test', '[', '[[', 'basename', 'dirname', 'true', 'false', 'tr', 'type', 'tee', 'cat', 'head', 'tail', 'wc', 'nl', 'tac', 'stat', 'file', 'readlink', 'realpath', 'touch', 'mkdir', 'rm', 'rmdir', 'unlink', 'cd', 'pushd', 'popd', 'pwd'].map((name): [string, Rule] => [name, never]),
]);

// PowerShell's aliases of these cmdlets; on Linux and macOS `ls`, `cp`, `mv`, `rm`, `cat` and `pwd` run the system's programs.
const CMDLET_ALIASES: ReadonlyMap<string, string> = new Map([
  ['gci', 'get-childitem'], ['dir', 'get-childitem'], ['copy', 'copy-item'], ['cpi', 'copy-item'], ['move', 'move-item'], ['mi', 'move-item'],
  ['gc', 'get-content'], ['type', 'get-content'], ['del', 'remove-item'], ['erase', 'remove-item'], ['rd', 'remove-item'], ['ri', 'remove-item'],
  ['gi', 'get-item'], ['rvpa', 'resolve-path'], ['ni', 'new-item'], ['md', 'new-item'], ['mkdir', 'new-item'], ['gp', 'get-itemproperty'],
  ['gpv', 'get-itempropertyvalue'], ['cd', 'set-location'], ['chdir', 'set-location'], ['sl', 'set-location'], ['pushd', 'push-location'],
  ['popd', 'pop-location'], ['gl', 'get-location'], ['ac', 'add-content'], ['ren', 'rename-item'], ['rni', 'rename-item'], ['echo', 'write-output'],
  ['write', 'write-output'],
]);
const WINDOWS_CMDLET_ALIASES: ReadonlyMap<string, string> = new Map([
  ['ls', 'get-childitem'], ['cp', 'copy-item'], ['mv', 'move-item'], ['cat', 'get-content'], ['rm', 'remove-item'], ['rmdir', 'remove-item'], ['pwd', 'get-location'],
]);

/** A PowerShell parameter word's name, lowercased, without its `-` and a `:value`; undefined for a word that is none. */
function parameterName(word: string): string | undefined {
  return /^[-\u2013\u2014\u2015]/.test(word) ? word.slice(1).split(':')[0]!.toLowerCase() : undefined;
}

/** Whether Get-ChildItem is given a parameter of `names` (any prefix, as PowerShell takes an unambiguous one), or a splat that may hold one. */
function itemParameter(args: Words, names: readonly string[]): boolean {
  return args.some((word) => {
    if (word === undefined || word.startsWith('@')) return true;
    const name = parameterName(word);
    // `-s` is -Recurse's alias
    return name !== undefined && (name === 's' || (name !== '' && names.some((parameter) => parameter.startsWith(name))));
  });
}

const RECURSING = ['recurse', 'depth'];

const CMDLET_RULES: ReadonlyMap<string, Rule> = new Map<string, Rule>([
  // Windows PowerShell 5.1 enters links with -Recurse (with -Include at least), pwsh 7 with -FollowSymlink; the tool may start either
  ['get-childitem', (args) => itemParameter(args, [...RECURSING, 'followsymlink'])],
  ['copy-item', always],
  ['move-item', always],
  // cmdlets that act on the path they name, never on what lies below it
  ...['remove-item', 'get-content', 'set-content', 'add-content', 'test-path', 'get-item', 'resolve-path', 'split-path', 'join-path', 'convert-path', 'new-item', 'rename-item',
    'get-itemproperty', 'get-itempropertyvalue', 'set-location', 'push-location', 'pop-location', 'get-location', 'out-file', 'out-null', 'out-string', 'out-host',
    'out-default', 'write-host', 'write-output', 'write-error', 'write-warning', 'write-verbose', 'write-debug', 'write-information', 'write-progress',
  ].map((name): [string, Rule] => [name, never]),
]);

// Windows' own programs named as a Git for Windows program is, by the table's name for them.
const WINDOWS_PROGRAMS: ReadonlyMap<string, string> = new Map([['tar', 'bsdtar']]);
// Where Git for Windows keeps its programs, as bash names them and as Windows does.
const GIT_PROGRAM_PATH = /^(?:\/usr\/bin\/|\/bin\/|\/mingw64\/bin\/|.*[\\/]git[\\/](?:usr[\\/]bin|bin|mingw64[\\/]bin)[\\/])[^\\/]+$/i;

/** The program `command` runs as the table reads it: a cmdlet's full name, or a program's name, both lowercased where the shell ignores case. */
function programOf(command: Words, dialect: ShellKind, platform: NodeJS.Platform): { readonly cmdlet: boolean; readonly name: string } | undefined {
  const written = command[0];
  if (written === undefined) return undefined;
  const last = written.split(/[\\/]/).at(-1)!;
  let name = platform === 'win32' || dialect === 'powershell' ? last.toLowerCase() : last;
  // PowerShell looks an alias up only by a bare name, and a cmdlet has no extension
  const extension = /\.[^.]*$/.test(name);
  if (dialect === 'powershell' && !extension) {
    const alias = last === written ? CMDLET_ALIASES.get(name) ?? (platform === 'win32' ? WINDOWS_CMDLET_ALIASES.get(name) : undefined) : undefined;
    if (alias !== undefined || name.includes('-')) return { cmdlet: true, name: alias ?? name };
  }
  if (platform !== 'win32') return { cmdlet: false, name };
  name = name.replace(/\.(?:exe|com)$/, '');
  const windows = WINDOWS_PROGRAMS.get(name);
  if (windows === undefined) return { cmdlet: false, name };
  // a bare name runs the first PATH finds: Git's own under bash, Windows' under PowerShell; a path elsewhere than Git's may be either
  const git = last === written ? dialect !== 'powershell' : GIT_PROGRAM_PATH.test(written);
  return { cmdlet: false, name: git ? name : windows };
}

/** The table's rule for `program`, a program it does not know following. */
function ruleOf(program: { readonly cmdlet: boolean; readonly name: string }): Rule {
  return (program.cmdlet ? CMDLET_RULES.get(program.name) : BASH_RULES.get(program.name)) ?? always;
}

/**
 * Whether `command` (its program's name first, as the shell runs it) follows the links below a folder it walks, by the tables
 * above; a program or option the check does not know follows, and so does a computed word, unless no option makes the command follow.
 */
export function followsLinks(command: Words, dialect: ShellKind, platform: NodeJS.Platform = process.platform): boolean {
  const program = programOf(command, dialect, platform);
  if (program === undefined) return true;
  const rule = ruleOf(program);
  const args = command.slice(1);
  if (rule === never) return false;
  return args.some((word) => word === undefined) || rule(args, platform);
}

/** Whether a listing (`ls`, `dir`, `du`, `tree`, Get-ChildItem) lists below the folders it names, so it reaches the links at every depth there. */
export function listsBelow(command: Words, dialect: ShellKind, platform: NodeJS.Platform = process.platform): boolean {
  const program = programOf(command, dialect, platform);
  const args = command.slice(1);
  if (program === undefined || args.some((word) => word === undefined)) return true;
  if (program.cmdlet) return program.name !== 'get-childitem' || itemParameter(args, RECURSING);
  if (program.name !== 'ls' && program.name !== 'dir' && program.name !== 'vdir') return true;
  return short(args, 'R') || long(args, LS, 'recursive') || (platform === 'win32' && program.name === 'dir' && windowsSwitch(args, '/s'));
}

/** How a copy or move writes into the folder it writes into (docs/link-index.md "Walkers that follow links"). */
export interface Destination {
  /** The index in the command of that folder; `cwd`: the folder the command runs in; undefined: any of its operands may be it. */
  readonly at: number | 'cwd' | undefined;
  /**
   * `tree`: it writes, and may delete, at every depth below the folder, through the links there; `names`: it writes each source's
   * last name directly in it, through a link of that name; `renames`: it replaces what lies there, a link included.
   */
  readonly writes: 'tree' | 'names' | 'renames';
  /** With `names` and a known folder: the indices in the command of the sources. */
  readonly sources: readonly number[];
}

type DestinationRule = (args: Words) => Destination | undefined;

/** The last word, where no option may name the target folder elsewhere (`-t`, `--target-directory`). */
function lastOperand(args: Words): number | undefined {
  if (optionWords(args).some((word) => word === undefined || /^-[^-]*t/.test(word) || word.startsWith('--t'))) return undefined;
  const last = args.length - 1;
  const word = args[last];
  const end = args.indexOf('--');
  if (last < 1 || word === undefined || word === '--' || (word.startsWith('-') && (end < 0 || end > last))) return undefined;
  return last;
}

/** The operands before `at`: every word after a `--`, and before it every word that is no option. */
function operandsBefore(args: Words, at: number): number[] {
  const end = args.indexOf('--');
  return args.flatMap((word, k) => (k < at && (end >= 0 && k > end ? true : !word!.startsWith('-') && k !== end) ? [k] : []));
}

/** GNU and Git for Windows cp: a recursive copy writes the sources' tree into the folder, a plain one each source's name (measured). */
const cpDestination: DestinationRule = (args) => {
  const recursive = short(args, 'rRa') || long(args, CP, 'recursive', 'archive') || optionWords(args).some((word) => word === undefined);
  const at = lastOperand(args);
  if (at === undefined) return { at: undefined, writes: recursive ? 'tree' : 'names', sources: [] };
  return { at, writes: recursive ? 'tree' : 'names', sources: operandsBefore(args, at) };
};

/** mv and ln replace a link in the folder by the name they write (measured: GNU mv on one file system and across, Git for Windows' mv and ln -sf). */
const renames: DestinationRule = (args) => {
  const at = lastOperand(args);
  return at === undefined ? undefined : { at, writes: 'renames', sources: [] };
};

/** robocopy's and xcopy's destination, their second word that is no switch; xcopy given one copies into the folder it runs in. */
function windowsCopy(cwdWhenAlone: boolean): DestinationRule {
  return (args) => {
    const operands: number[] = [];
    for (const [k, word] of args.entries()) {
      if (word === undefined) return { at: undefined, writes: 'tree', sources: [] };
      if (!word.startsWith('/')) operands.push(k);
    }
    const at = operands[1] ?? (cwdWhenAlone && operands.length === 1 ? 'cwd' : undefined);
    return { at, writes: 'tree', sources: [] };
  };
}

// Copy-Item's and Move-Item's parameters and common parameters, by what their value is: an item read, the destination, other text, or none (a switch).
const ITEM_PARAMETERS: ReadonlyMap<string, 'source' | 'destination' | 'value' | 'switch'> = new Map([
  ['path', 'source'], ['literalpath', 'source'], ['destination', 'destination'],
  ...['filter', 'include', 'exclude', 'erroraction', 'warningaction', 'informationaction', 'progressaction', 'errorvariable', 'warningvariable', 'informationvariable', 'outvariable', 'outbuffer', 'pipelinevariable'].map((name): [string, 'value'] => [name, 'value']),
  ...['recurse', 'force', 'container', 'passthru', 'whatif', 'confirm', 'verbose', 'debug'].map((name): [string, 'switch'] => [name, 'switch']),
]);
const ITEM_ALIASES: ReadonlyMap<string, string> = new Map([
  ['lp', 'literalpath'], ['pspath', 'literalpath'], ['wi', 'whatif'], ['cf', 'confirm'], ['vb', 'verbose'], ['db', 'debug'], ['ea', 'erroraction'], ['wa', 'warningaction'],
  ['infa', 'informationaction'], ['proga', 'progressaction'], ['ev', 'errorvariable'], ['wv', 'warningvariable'], ['iv', 'informationvariable'], ['ov', 'outvariable'],
  ['ob', 'outbuffer'], ['pv', 'pipelinevariable'],
]);

/** The Copy-Item or Move-Item parameter `name` stands for, as PowerShell takes an alias or an unambiguous prefix; undefined for any other. */
function itemParameterOf(name: string): string | undefined {
  const alias = ITEM_ALIASES.get(name);
  if (alias !== undefined || ITEM_PARAMETERS.has(name)) return alias ?? name;
  const matches = [...ITEM_PARAMETERS.keys()].filter((parameter) => name !== '' && parameter.startsWith(name));
  return matches.length === 1 ? matches[0] : undefined;
}

/** Copy-Item's and Move-Item's sources and -Destination, by name or position (Path first, Destination second); undefined where a parameter it does not know may take one. */
function itemOperands(args: Words): { readonly sources: number[]; readonly at: number | 'cwd' } | undefined {
  const sources: number[] = [];
  let at: number | undefined;
  const positional: number[] = [];
  for (let k = 0; k < args.length; k++) {
    const word = args[k];
    if (word === undefined || word.startsWith('@')) return undefined;
    const name = parameterName(word);
    if (name === undefined) {
      positional.push(k);
      continue;
    }
    const kind = ITEM_PARAMETERS.get(itemParameterOf(name) ?? '');
    if (kind === undefined) return undefined;
    if (kind === 'switch') continue;
    const valueAt = word.includes(':') ? k : k + 1;
    if (valueAt >= args.length) return undefined;
    k = valueAt;
    if (kind === 'destination') at = valueAt;
    else if (kind === 'source') sources.push(valueAt);
  }
  if (sources.length === 0 && positional.length > 0) sources.push(positional.shift()!);
  if (at === undefined && positional.length > 0) at = positional.shift();
  if (positional.length > 0) return undefined;
  return { sources, at: at ?? 'cwd' };
}

/** Copy-Item writes into the links of its destination folder (measured, pwsh 7 and 5.1): a recursive copy at every depth, a plain one by each source's name. */
const copyItem: DestinationRule = (args) => {
  const recursive = args.some((word) => word === undefined || word.startsWith('@') || (parameterName(word) !== undefined && itemParameterOf(parameterName(word)!) === 'recurse'));
  const operands = itemOperands(args);
  const writes = recursive ? 'tree' : 'names';
  return operands === undefined ? { at: undefined, writes, sources: [] } : { at: operands.at, writes, sources: operands.sources };
};

const moveItem: DestinationRule = (args) => {
  const at = itemOperands(args)?.at;
  return typeof at === 'number' ? { at, writes: 'renames', sources: [] } : undefined;
};

const DESTINATIONS: ReadonlyMap<string, DestinationRule> = new Map([
  ['cp', cpDestination],
  ['mv', renames],
  ['ln', renames],
  ['robocopy', windowsCopy(false)],
  ['xcopy', windowsCopy(true)],
]);
const CMDLET_DESTINATIONS: ReadonlyMap<string, DestinationRule> = new Map([['copy-item', copyItem], ['move-item', moveItem]]);

/** The folder a copy or move writes into and how it writes there; undefined for a command that is neither. Indices count the program's name. */
export function destinationOf(command: Words, dialect: ShellKind, platform: NodeJS.Platform = process.platform): Destination | undefined {
  const program = programOf(command, dialect, platform);
  if (program === undefined) return undefined;
  const found = (program.cmdlet ? CMDLET_DESTINATIONS : DESTINATIONS).get(program.name)?.(command.slice(1));
  if (found === undefined) return undefined;
  return { at: typeof found.at === 'number' ? found.at + 1 : found.at, writes: found.writes, sources: found.sources.map((k) => k + 1) };
}
