// The control-file verdict on one tool call (docs/permissions.md "Control files"): which control files it names, and what that means.
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ControlFileBlock, ControlFilePrompt } from '../../shared/types/permissions';
import { englishText, type LocalizedText } from '../../shared/localized-text';
import { l } from '../l10n';
import { envSpellings } from '../../shared/env-spellings';
import { SHELL_TOOLS, TOOL_BASH, TOOL_GENERATE_IMAGE, TOOL_GLOB, TOOL_GREP, TOOL_IMPORT_ASSET, TOOL_LS, TOOL_READ, TOOL_THEME_SET, isMcpResourceToolName } from '../../shared/tool-names';
import { themeCallSource } from '../../shared/themes/asset-source';
import { ControlIndex, controlFileBlock, controlFilePrompt, excepted, stricterMatch, type ControlEntry, type ControlMatch } from '../control-files';
import { pathOpenerOf, type PathOpener, type PathQueries } from '../canonical-path';
import { placedReads } from '../mapped-drives';
import { loadedFileUrl, UNPARSED_FILE_URL } from '../browser/loaded-file-url';
import { isDesignToolName } from '../design/rule-set';
import { designToolProjectPaths } from '../design/project-reads';
import { argumentRoles, closingBrace, closingDoubleQuote, COMPUTED_TEXT, DECLARATION_BUILTINS, ENV_SETTERS, expansionEnd, implicitRoot, innerCommands, MAX_PARSED_COMMAND_LENGTH, optionPosition, parallelCommands, parseShellStructure, PROCESS_ID, UNREAD_TEXT, wrapping, type InputCode, type PositionalWords, type ReplacedWord, type ReplaceInput, type ShellFlavor, type ShellHeredoc, type ShellKind, type ShellLoop, type ShellPart, type ShellRedirect, type ShellSegment, type ShellStructure, type ShellText, type ReadOnlyVerdict, type UserSwitch, type Wrapping } from './readonly-shell';
import { userDatabase, userIn } from './user-homes';
import { braceCover, braceExpansion } from './bash-braces';
import { bashGlob, type BashGlobOptions } from './bash-glob';
import { psHasWildcard, psPathSegment } from './ps-wildcard';
import { mayExpandWildcards, searchStringAt, WINDOWS_WILDCARD, windowsWildcard } from './windows-wildcard';
import { cmdCommands, cmdSwitches, cmdTokens, parseCmdLine, type CmdCommand, type CmdSegment, type CmdVariable } from './cmd-structure';
import { PS_REDIRECTION, psCommandLines, psCommandTokens, psEscapeForms, psExpression, scanPowershell, type PsSegment } from './ps-structure';
import { normalizeWindowsShellPath, readPathCandidates, resolveToCwd, TOOL_FILE_URL, toolPathText } from './tools/search-tools';
import { importAssetProjectPath } from '../design/citations';
import { FULL_TOOL_CATALOG, GATEABLE_MODULE_NAMES } from './tools/tool-catalog';
import { toolCategory } from './tool-normalization';
import { BASH_UNREAD, drivesOf, msysCommandLine, nativeArgumentReadings, onChatHosts, SHELL_SET_VARIABLE, toolShell } from './worktree-isolation';
import { DEFAULT_MOUNTS, gitBashMounts, gitBashNamespace, type GitBashMounts, type GitBashNamespace, type GitBashUnreadable } from './git-bash-mounts';
import { argumentKept, msysArgument } from './git-bash-arguments';
import { lookUpBash } from '../system-tools';
import { destinationOf, followsLinks, listsBelow, type Destination } from './link-following';
import { personalConfigRoot } from '../worktrees/personal-config';
import { credentialLinkReads, linkIndexFor, LinkReads, type IndexedLink, type PlaceFolders } from '../link-index';
import { platform } from '../platform-host';

/** A block (card data absent only when the check could not decide) with the agent's English reason, or a Yes/No ask. */
export type ControlVerdict = { readonly block?: ControlFileBlock; readonly reason: string } | { readonly ask: ControlFilePrompt } | undefined;

export interface ControlCallFacts {
  /** A shell call's `provenReadOnlyShell` verdict; without one the command may write. */
  readonly shellVerdict?: ReadOnlyVerdict;
  /** The bash the Bash tool starts, the chat's `shellPath`; absent, the one `lookUpBash` finds. */
  readonly bash?: string;
  /** The text pi's bash tool runs before each command (`${commandPrefix}\n${command}`). */
  readonly commandPrefix?: string;
  /** The environment the shell tools start with (`shellToolEnv`); absent, this process's. */
  readonly shellEnv?: Readonly<Record<string, string | undefined>>;
  /** A read-only-annotated MCP tool, whose string inputs name files it reads. */
  readonly mcpReadOnly: boolean;
  /**
   * Whether the definition pi runs under the call's name is a pi extension's rather than Damocles' or pi's own, whatever the name;
   * absent where no registry of the session's tools is at hand, which decides by the name.
   */
  readonly foreign?: boolean;
}

/** How a call reaches a path it names. `search` walks below it and leaves credentials out, `upload` sends all below it, `unknown` may read or write it. */
type Access = 'read' | 'write' | 'search' | 'upload' | 'unknown';

// A value spelled as a path of this computer: a drive, a UNC path or `~`, and on POSIX any absolute path.
const OS_PATH = process.platform === 'win32' ? /^(?:[A-Za-z]:[\\/]|\\\\|~)/ : /^[/~]/;
// An input key whose value an extension's tool reads as a path, compared without case, `_` or `-` (`file_path`, `outputDir`).
const PATH_KEY = /(?:path|paths|file|files|filename|filenames|dir|dirs|directory|directories|folder|folders)$|^(?:target|targets|cwd|dest|destination|src|source|sources|output|out|root|location|url|uri)$/;
// The longest path Windows opens; longer or multi-line text names no path whole.
const MAX_PATH_CHARS = 32_767;
const BROWSER_URL_TOOLS: ReadonlySet<string> = new Set(['BrowserOpen', 'BrowserNavigate', 'BrowserTabs']);
// Bounds the file system reads of one decision; past them the check cannot decide, and the call is blocked.
const MAX_PATH_CHECKS = 4096;
const MAX_BASES = 1024;
const MAX_INPUT_DEPTH = 32;
// How many links leading out of the folders a walker that follows links walks one decision judges before it decides nothing.
const MAX_RESOLVED_LINKS = 4096;
// Runs of one decision that read the links they lacked; a fetch reads a chain of links whole, so more passes mean links the check cannot place.
const MAX_LINK_PASSES = 8;
const UNDECIDED = englishText(l('This call names more paths, folders or nested values than Damocles checks for sign-in and settings files, so it was blocked. Split it into smaller calls.'));
// A part of the command only known when it runs decides which files it opens (`TextScan.cannotTell`).
const UNREADABLE_TEXT = l('Damocles could not tell which files this command opens, so it was blocked. Write out in the command the paths it opens.');
// The same for a call that is no shell command, whose strings may name a file through a part the check cannot read.
const UNREADABLE_CALL = l('Damocles could not tell which files this call opens, so it was blocked. Write out the paths it opens.');
// A folder whose links could not all be read, a walk past its entry budget included; the decision's own bounds keep UNDECIDED.
const unreadLinks = (folder: string): LocalizedText => l('Damocles could not read every link below {0} that this call may follow, so it was blocked. Name the files it opens, or point it at a smaller folder.', folder);
// An fstab of the chat's Git Bash that the runtime may read where the check could not, so no Git Bash path can be placed.
const unreadFstab = (file: string, error: string): LocalizedText => l('Damocles could not read {0} ({1}), which decides where Git Bash\'s paths lead, so this command was blocked. Make the file readable.', file, error);
// A Bash command longer than the gate parses, which the Bash tool refuses with the same guidance (`COMMAND_TOO_LONG`).
const TOO_LONG_COMMAND = l('This command is longer than Damocles checks for sign-in and settings files, so it was blocked. Write long content to a file with the Write tool, then run it as a script file.');
// The git on PATH gave no answer about the Git Bash the shell tools run (`lookUpBash`), which a later call asks again.
const UNLOCATED_SHELL = l('Damocles could not locate Git Bash, which decides where this command\'s paths lead, so it was blocked. Try again.');
const UNLOCATED = { unlocated: true } as const;
/** What places a Git Bash word (`TextScan.msys`): its bash's mounts, an fstab it could not read, or UNLOCATED. */
type ShellMounts = GitBashMounts | GitBashUnreadable | typeof UNLOCATED;
// An extension's tool given a folder above a credential may open every file below it.
const HOLDS_SIGN_INS = l('This call names a folder that holds your sign-ins and keys, and the tool may open any file below it, so it was blocked. Name the files it opens instead.');

/** Reads nothing off this computer's drives but the session folder's and home's hosts: a word may name any server (docs/permissions.md "Control files"). */
export async function controlFileVerdict(name: string, input: Record<string, unknown>, cwd: string, facts: ControlCallFacts): Promise<ControlVerdict> {
  const since = performance.now();
  // the entries' and the call's own paths' reads are made off the host thread, and share their answers
  const local = placedReads(credentialLinkReads(since));
  const hosts = [cwd, os.homedir()];
  const linkIndex = linkIndexFor(platform());
  // the drives a verdict reads first, placed beside the index load, or its first run would guess them and read nothing; the link index's folders checked in place beside them
  const [loaded, gitBash] = await Promise.all([
    ControlIndex.load(cwd, { entries: local }),
    process.platform === 'win32' && SHELL_TOOLS.has(name) ? shellMounts(facts.bash) : undefined,
    linkIndex.checkRoots(),
    ...drivesOf(hosts).map((drive) => local.ask('dosDevice', drive)),
  ]);
  const links = new LinkReads(linkIndex, loaded.credentialSpellings(), since);
  // where the links a fetch finds lead, placed by the decision's own reads, which the next run reads again
  const place: PlaceFolders = async (paths) => {
    const [placed] = await local.settleInWaves([(queries) => {
      const reading = loaded.reading(rememberedQueries(onChatHosts(queries, hosts)));
      return paths.map((p) => (reading.isFolder(p) ? reading.canonical(p) : undefined));
    }]);
    return placed!;
  };
  for (let pass = 0; ; pass++) {
    // each run reads through fresh wrappers, since a run in waves answers what it lacks with guesses
    const [judged] = await local.settleInWaves([(queries) => {
      links.beginRun();
      return verdictOf(name, input, cwd, facts, loaded.reading(rememberedQueries(onChatHosts(queries, hosts))), links, gitBash);
    }]);
    // the last run, which read answers alone, judged without the links it lacked
    if (!links.lacks || judged!.settled) return judged!.verdict;
    if (pass >= MAX_LINK_PASSES) return { reason: UNDECIDED };
    await links.fetch(place);
  }
}

/** A call's verdict, and whether reading more links can change it: a scan left undecided blocks whatever they hold. */
interface Judged {
  readonly verdict: ControlVerdict;
  readonly settled: boolean;
}

/**
 * The mounts of the bash the shell tools run (`gitBashMounts`): `bash`, else the one `lookUpBash` finds, else Git's default table
 * over an unknown install folder; none for WSL's bash, which no msys2 runtime starts. UNLOCATED where lookUpBash cannot tell.
 */
async function shellMounts(bash: string | undefined): Promise<ShellMounts | undefined> {
  const found = bash === undefined ? await lookUpBash() : { bash };
  if (found === undefined) return UNLOCATED;
  if (found.bash === undefined) return DEFAULT_MOUNTS;
  return toolShell(found.bash) === 'wsl' ? undefined : gitBashMounts(found.bash);
}

function verdictOf(name: string, input: Record<string, unknown>, cwd: string, facts: ControlCallFacts, index: ControlIndex, links: LinkReads, gitBash: ShellMounts | undefined): Judged {
  if (facts.foreign ?? (!name.startsWith('mcp__') && !damoclesTool(name))) return extensionVerdict(input, cwd, index, links);
  if (SHELL_TOOLS.has(name)) return shellVerdict(name, input, cwd, index, facts, links, gitBash);
  const named = namedPaths(name, input, cwd);
  if (named !== undefined) {
    const judged = index.leftTo(name);
    let verdict: ControlVerdict;
    for (const { target, access, spelled, readName } of named) {
      for (const opened of readName === true ? readCandidates(judged, target) : [target]) verdict = stricterVerdict(verdict, pathVerdict(judged, opened, access, cwd, spelled === true, pathOpenerOf(name)));
    }
    return { verdict, settled: false };
  }
  const readsStrings = isMcpResourceToolName(name) || name === TOOL_GENERATE_IMAGE;
  if (!name.startsWith('mcp__') && !readsStrings) return { verdict: undefined, settled: false };
  // a tool that is no plain file tool: any string it is given may name a file it opens
  const reads = facts.mcpReadOnly || readsStrings;
  const scan = new TextScan(index, cwd, 'bash', links);
  const strings = stringsOf(input);
  if (strings === undefined) return { verdict: { reason: UNDECIDED }, settled: true };
  for (const text of strings) {
    // a whole value written as a path of this computer is a path argument; a folder above a control file is refused, as the tool may walk it, following its links
    const walked = OS_PATH.test(text);
    scan.word(text, { ancestors: walked, bareIsName: true, follows: walked });
    scan.pieces(text);
    scan.cds(text);
  }
  scan.finish();
  return { verdict: unsureVerdict(scan, UNREADABLE_CALL) ?? matchVerdict(scan.match, reads ? 'read' : 'unknown', false), settled: scan.undecided };
}

/**
 * A finished scan's block before its match is judged: an undecided one, or a credential only a part the check cannot read may
 * name, which gets `possible` and no card, since the card would claim the call names it.
 */
function unsureVerdict(scan: TextScan, possible: LocalizedText): ControlVerdict {
  if (scan.undecided) return { reason: scan.unreadable !== undefined ? englishText(scan.unreadable) : UNDECIDED };
  if (scan.match?.class === 'credential' && scan.certain?.class !== 'credential') return { reason: englishText(possible) };
  return undefined;
}

/**
 * A pi extension's tool, which may read or write what its strings name (docs/permissions.md "Control files"): a whole value
 * written as a path of this computer, and one under a key named like a path, is a path it may open, walk and follow links below;
 * every string is read for the control paths it spells out below the home, which spends none of the decision's bounds, so prose
 * of any size names a file only by spelling it.
 */
function extensionVerdict(input: Record<string, unknown>, cwd: string, index: ControlIndex, links: LinkReads): Judged {
  const scan = new TextScan(index, cwd, 'bash', links);
  const values = keyedStringsOf(input);
  if (values === undefined) return { verdict: { reason: UNDECIDED }, settled: true };
  for (const { key, text } of values) {
    scan.freeText(text);
    if (text.length > MAX_PATH_CHARS || /[\r\n]/.test(text)) continue;
    const keyed = PATH_KEY.test(key.replace(/[_-]/g, '').toLowerCase());
    if (keyed || OS_PATH.test(text)) scan.word(text, { ancestors: true, bareIsName: !keyed, follows: true });
  }
  scan.finish();
  const { match } = scan;
  const [entry, named] = match === undefined ? [] : [match.entry, match.target].map((p) => comparable(index.canonical(p)));
  const namesFolder = match?.class === 'credential' && match.undecided === undefined && match.indexing !== true && entry !== named && atOrBelowKey(entry!, named!);
  const verdict: ControlVerdict = namesFolder ? { block: { kind: 'credential', reason: HOLDS_SIGN_INS }, reason: englishText(HOLDS_SIGN_INS) } : matchVerdict(match, 'unknown', false);
  return { verdict: unsureVerdict(scan, UNREADABLE_CALL) ?? verdict, settled: scan.undecided };
}

/** Every string in an input with the key it is under, an array's items under the array's; undefined past MAX_INPUT_DEPTH. */
function keyedStringsOf(value: unknown, key = '', depth = 0): { key: string; text: string }[] | undefined {
  if (typeof value === 'string') return [{ key, text: value }];
  if (value === null || typeof value !== 'object') return [];
  if (depth > MAX_INPUT_DEPTH) return undefined;
  const found: { key: string; text: string }[] = [];
  for (const [name, item] of Object.entries(value as Record<string, unknown>)) {
    const strings = keyedStringsOf(item, Array.isArray(value) ? key : name, depth + 1);
    if (strings === undefined) return undefined;
    found.push(...strings);
  }
  return found;
}

let damoclesToolNames: ReadonlySet<string> | undefined;

/** Whether `name` is one of Damocles' own tools, whose inputs the checks above read by role; any other comes from a pi extension. */
function damoclesTool(name: string): boolean {
  // built at the first call: the catalog's modules import this one through the permission gate
  damoclesToolNames ??= new Set([...FULL_TOOL_CATALOG.map((entry) => entry.name), ...GATEABLE_MODULE_NAMES]);
  return damoclesToolNames.has(name) || isMcpResourceToolName(name);
}

/** The names pi's Read tries for `resolved` (`readPathCandidates`), up to the first that exists, which it opens. */
function readCandidates(index: ControlIndex, resolved: string): string[] {
  const tried: string[] = [];
  for (const candidate of readPathCandidates(resolved)) {
    tried.push(candidate);
    if (index.exists(index.canonical(candidate))) break;
  }
  return tried;
}

/** `queries` answering each path once, as `onChatHosts` walks a path's links again on every read. */
function rememberedQueries(queries: PathQueries): PathQueries {
  const once = <T>(read: (p: string) => T): ((p: string) => T) => {
    const answers = new Map<string, T>();
    return (p) => {
      // a `PathQueries` read answers null for nothing, never undefined
      let answer = answers.get(p);
      if (answer === undefined) {
        answer = read(p);
        answers.set(p, answer);
      }
      return answer;
    };
  };
  return {
    realpath: once(queries.realpath),
    lstat: once(queries.lstat),
    lstatBigint: once(queries.lstatBigint),
    readlink: once(queries.readlink),
    readText: once(queries.readText),
    exists: once(queries.exists),
    hardLinkNames: once(queries.hardLinkNames),
    hostIdentity: queries.hostIdentity,
    dosDevice: queries.dosDevice,
    shareFolder: queries.shareFolder,
  };
}

/**
 * The paths a file tool opens, as the tool resolves them, each with how it opens it; undefined for a tool that is no file tool.
 * `spelled`: the target is text that names no path the tool resolves, so only what the text spells is matched. `readName`: the
 * tool opens it as pi's Read does, the first of its names that exists (`readCandidates`).
 */
function namedPaths(name: string, input: Record<string, unknown>, cwd: string): { target: string; access: Access; spelled?: true; readName?: true }[] | undefined {
  const named = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);
  const resolved = (value: unknown, access: Access): { target: string; access: Access }[] => {
    const written = named(value);
    return written === undefined ? [] : [{ target: resolveToCwd(written, cwd), access }];
  };
  const readNames = (value: unknown) => resolved(value, 'read').map((target) => ({ ...target, readName: true as const }));
  if (name === TOOL_READ) return readNames(input['file_path']);
  if (name === TOOL_GREP || name === TOOL_GLOB || name === TOOL_LS) return resolved(named(input['path']) ?? '.', 'search');
  if (name === TOOL_IMPORT_ASSET) {
    // a project path the readers would open as different files is refused by the tool and by the rules, reading nothing
    const project = named(input['path']);
    const opened = project === undefined ? undefined : importAssetProjectPath(project, cwd);
    return [...(opened === undefined ? [] : [{ target: opened, access: 'read' as const }]), ...readNames(input['file'])];
  }
  if (isDesignToolName(name) && name !== TOOL_IMPORT_ASSET) return designToolProjectPaths(name, input, cwd).map((target) => ({ target, access: 'read' as const }));
  if (name === TOOL_THEME_SET) {
    const source = themeCallSource(input);
    return source !== undefined && 'kind' in source && source.kind === 'file' ? resolved(source.file, 'read') : [];
  }
  // an upload of a folder sends every file below it
  if (name === 'BrowserUpload') {
    const paths = Array.isArray(input['paths']) ? input['paths'] : [];
    return paths.flatMap((value) => (typeof value === 'string' && path.isAbsolute(value) ? [{ target: path.resolve(value), access: 'upload' as const }] : []));
  }
  if (BROWSER_URL_TOOLS.has(name)) {
    const url = named(input['url']);
    const file = url === undefined ? undefined : loadedFileUrl(url);
    if (file === undefined) return [];
    // a file: URL Node cannot place names no path to compare, so only its spelling is read; the browser only reads a page
    if (file === UNPARSED_FILE_URL) return [{ target: url!, access: 'read', spelled: true }];
    try {
      return [{ target: path.resolve(fileURLToPath(file)), access: 'read' }];
    } catch (err) {
      // a path Node cannot give (`loadedFile` in permission-gate.ts): only its spelling is read
      if (refusedFileUrl(err)) return [{ target: url!, access: 'read', spelled: true }];
      throw err;
    }
  }
  if (name === TOOL_GENERATE_IMAGE) {
    const target = named(input['file_path']);
    return target === undefined ? undefined : [{ target: resolveToCwd(target, cwd), access: 'write' }];
  }
  if (toolCategory(name) === 'write') return [...resolved(input['file_path'], 'write'), ...resolved(input['notebook_path'], 'write'), ...resolved(input['path'], 'write')];
  return undefined;
}

function pathVerdict(index: ControlIndex, target: string, access: Access, cwd: string, spelled: boolean, opener: PathOpener): ControlVerdict {
  if (spelled) {
    const scan = new TextScan(index, cwd, 'bash');
    scan.pieces(target);
    scan.cds(target);
    scan.finish();
    return matchVerdict(scan.match, access, false);
  }
  // a spelling the reads may not place (a UNC or device path, a drive mapped to a loopback share) still names its file in its text
  const scan = new TextScan(index, cwd, 'bash');
  scan.spelledTails(target, /^[\\/]{2}/.test(target));
  let match = stricterMatch(index.classify(target, opener), scan.match);
  // An upload of a folder above a credential sends it; a search leaves it out instead (search-tools.ts).
  const below = access === 'upload' && match === undefined ? index.below(target, 'credential', opener)[0] : undefined;
  if (below !== undefined) match = matchOfEntry(below.entry, target);
  // a credential whose place could not be read may lie in any folder a search or an upload reads
  if ((access === 'search' || access === 'upload') && match === undefined) match = index.unplacedIn(target);
  return matchVerdict(match, access === 'write' ? 'write' : 'read', false);
}

/** What one match means for a call that reaches it by `access`; `shell` picks the prompt's shell wording. */
function matchVerdict(match: ControlMatch | undefined, access: Access, shell: boolean): ControlVerdict {
  if (match === undefined) return undefined;
  if (match.class === 'credential') {
    const block = controlFileBlock(match, access === 'read' ? 'read' : 'write');
    return { block, reason: englishText(block.reason) };
  }
  if (access === 'read') return undefined;
  if (match.class === 'state') {
    const block = controlFileBlock(match, access !== 'unknown' ? 'write' : shell ? 'command' : 'call');
    return { block, reason: englishText(block.reason) };
  }
  return { ask: controlFilePrompt(match, shell) };
}

function stricterVerdict(a: ControlVerdict, b: ControlVerdict): ControlVerdict {
  if (a === undefined || b === undefined) return a ?? b;
  if ('reason' in a) return a;
  return 'reason' in b ? b : a;
}

/** `written`: `target` is the command's text, which the check could not resolve. */
function matchOfEntry(entry: ControlEntry, target = entry.path, written = false): ControlMatch {
  return { class: entry.class, entry: entry.path, target, ...(entry.kind ? { kind: entry.kind } : {}), ...(entry.model ? { model: true as const } : {}), ...(written ? { written: true as const } : {}) };
}

/** Every string in an input, nested objects and arrays included; undefined past MAX_INPUT_DEPTH, which no check reads. */
function stringsOf(value: unknown, depth = 0): string[] | undefined {
  if (typeof value === 'string') return [value];
  if (value === null || typeof value !== 'object') return [];
  if (depth > MAX_INPUT_DEPTH) return undefined;
  const found: string[] = [];
  for (const item of Object.values(value as Record<string, unknown>)) {
    const strings = stringsOf(item, depth + 1);
    if (strings === undefined) return undefined;
    found.push(...strings);
  }
  return found;
}

const CD_COMMANDS: ReadonlySet<string> = new Set(['cd', 'pushd', 'chdir', 'sl', 'set-location', 'push-location']);
// A wrapper's word that may drop or replace inherited variables: env's `-i`, `-u`, `-S`, a lone `-`, their long forms, exec's
// `-c`, and a `NAME=value` word.
const DROPS_INHERITED = /^(?:-(?:$|[^-]*[iuSc]|-[ius])|[A-Za-z_]\w*\+?=)/;
// Variables bash reads at start that run code or define functions before the command (bash's `run_startup_files`, `initialize_shell_functions`).
const STARTUP_CODE = /^(?:BASH_ENV|ENV|BASH_FUNC_.*%%)$/i;

/** A command proven read-only may read state and authority files, never a credential. */
function shellVerdict(name: string, input: Record<string, unknown>, cwd: string, index: ControlIndex, facts: ControlCallFacts, links: LinkReads, gitBash: ShellMounts | undefined): Judged {
  const command = typeof input['command'] === 'string' ? input['command'] : '';
  const dialect = name === TOOL_BASH ? 'bash' : 'powershell';
  const environment = facts.shellEnv ?? process.env;
  if (dialect === 'bash' && command.length > MAX_PARSED_COMMAND_LENGTH) return { verdict: { reason: englishText(TOO_LONG_COMMAND) }, settled: true };
  const scan = new TextScan(index, cwd, dialect, links, gitBash, cwd, environment, facts.shellVerdict?.readOnly !== true);
  // a prefix or startup code may rename any command or set any variable, so no command name is known
  const opaque = (facts.commandPrefix ?? '') !== '' || Object.entries(environment).some(([key, value]) => STARTUP_CODE.test(key) && value !== undefined && value !== '');
  if (dialect === 'bash') bashText(command, scan, true, !opaque, 0);
  else powershellText(command, scan);
  scan.finish();
  // a state file a word the command writes names gets the write reason; any other, that the check could not prove a read
  const writes = scan.match?.class === 'state' && scan.written?.class === 'state';
  return { verdict: unsureVerdict(scan, UNREADABLE_TEXT) ?? matchVerdict(scan.match, facts.shellVerdict?.readOnly === true ? 'read' : writes ? 'write' : 'unknown', true), settled: scan.undecided };
}

// Commands that print names and sizes, never file contents; a listing whose output nothing reads back may name a folder above a credential.
const LISTERS: ReadonlySet<string> = new Set(['ls', 'dir', 'vdir', 'tree', 'du', 'gci', 'get-childitem']);
// The commands that print the folders a cd led to, as the variable that holds them.
const FOLDER_PRINTERS: ReadonlyMap<string, string> = new Map([['pwd', '${PWD}'], ['dirs', '${DIRSTACK}'], ['pushd', '${DIRSTACK}'], ['popd', '${DIRSTACK}']]);

// How deep shell code given to a shell (`bash -c`, `eval`, a heredoc) is parsed; past it the call is undecided.
const MAX_NESTED_SHELLS = 8;
// Command identity, beside the roles table (`argumentRoles`): the commands that change which program a later command name
// runs or where output goes, or run code that reads the words the shell kept (a trap, the history), or print them (a job's text).
const RENAMING_COMMANDS: ReadonlySet<string> = new Set(['alias', 'unalias', 'enable', 'hash', 'shopt', 'exec', 'eval', 'source', '.', 'trap', 'fc', 'history', 'jobs', 'fg', 'bg']);
// The variables that choose a program, hold code bash runs later or turn on options a bash it starts reads its text with;
// a new way bash has to set a variable joins `renamesCommands`.
const RENAMING_VARIABLES: ReadonlySet<string> = new Set(['PATH', 'EXECIGNORE', 'BASH_ENV', 'ENV', 'BASH_ALIASES', 'BASH_CMDS', 'BASH_LOADABLES_PATH', 'PS0', 'PS1', 'PS2', 'PS3', 'PS4', 'PROMPT_COMMAND', 'SHELLOPTS', 'BASHOPTS']);
// What bash keeps of words already run: `$_`, an indirect `${!name}` (which may name `_`), and `BASH_EXECUTION_STRING` and its kin.
const KEPT_WORDS = /\$\{?!|\$\{?_(?![A-Za-z0-9])|\$\{?BASH/;
// A word assigning an array element (`X[1]=v`, `X[a[0]]=v`), which the parse reads as a command word.
const ELEMENT_ASSIGNMENT = /^[A-Za-z_]\w*\[[\s\S]*\]\+?=/;
// A setter's word: its name, the subscript before its `=` (or ending the word), a `+` before the `=`, and its value.
const SETTER_WORD = /^([^=[+]*)(?:\[([\s\S]*?)\](?=\+?=)|\[([\s\S]*)\]$)?(?:(\+?)=([\s\S]*))?/;
// Each `[subscript]=` of a compound array value (`a=([1]=x)`).
const COMPOUND_SUBSCRIPT = /\[([\s\S]*?)\]\+?=/g;

/**
 * Whether a bash text may change what a command name runs, or read a word the shell kept, so no word is data by its command's
 * role; what it reads: docs/invariants.md "Permissions and plan mode" (`renamesCommands`).
 */
function renamesCommands(text: string, structure: ShellStructure): boolean {
  const structures: ShellStructure[] = [];
  const collect = (parsed: ShellStructure): void => {
    structures.push(parsed);
    for (const segment of parsed.segments) segment.substitutions.forEach(collect);
  };
  collect(structure);
  if (structures.some((parsed) => parsed.processSubstitutions || parsed.promptExpansions)) return true;
  const live = unread(text, structure.inert);
  if (KEPT_WORDS.test(live)) return true;
  // each variable the text sets, with the text of each value it gives, undefined where no text gives it whole
  const sets = new Map<string, Array<string | undefined>>();
  const set = (name: string, value: string | undefined): void => {
    sets.set(name, [...(sets.get(name) ?? []), value]);
  };
  // the texts bash evaluates as arithmetic, judged once `sets` holds every variable the text sets
  const evaluated = arithmeticTexts(live, text);
  // a setter's word: a computed name, or one naming a renaming variable; its subscript and a compound value are arithmetic
  const setsRenaming = (word: string): boolean => {
    const [, name, element, unassigned, append, value] = SETTER_WORD.exec(word)!;
    const subscript = element ?? unassigned;
    set(name!, subscript === undefined && append === '' ? value : undefined);
    if (subscript !== undefined) evaluated.push(subscript);
    if (value?.startsWith('(') === true) evaluated.push(value);
    return /[$`]/.test(name!) || RENAMING_VARIABLES.has(name!);
  };
  for (const parsed of structures) for (const loop of parsed.loops) if (loop.variable !== undefined) set(loop.variable, undefined);
  for (const [, indirect, name] of live.matchAll(DEFAULT_ASSIGNMENT)) if (indirect === '') set(name!, undefined);
  const segments = structures.flatMap((parsed) => parsed.segments);
  for (const segment of segments) {
    const { words } = segment;
    for (const assignment of segment.assignments) {
      const compound = assignment.raw?.startsWith('(') === true;
      for (const [, subscript] of compound ? assignment.raw!.matchAll(COMPOUND_SUBSCRIPT) : []) evaluated.push(subscript!);
      set(assignment.name, assignment.append || compound ? undefined : decodedText(assignment.value, assignment.template, undefined));
    }
    if (segment.assignments.some((assignment) => /[$`]/.test(assignment.name) || RENAMING_VARIABLES.has(assignment.name))) return true;
    if (words.length === 0) continue;
    if (words[0] === undefined) return true;
    for (let k = 0; k < words.length && ELEMENT_ASSIGNMENT.test(decodedWord(segment, k)); k++) if (setsRenaming(decodedWord(segment, k))) return true;
    const { names } = wrapping(words, 'bash');
    if (names.some((k) => RENAMING_COMMANDS.has(words[k] ?? ''))) return true;
    // a wrapper's `NAME=value` words, up to the command it runs, set that command's environment; a computed word may be one
    for (const [n, wrapper] of names.entries()) {
      if (!ENV_SETTERS.has(words[wrapper] ?? '')) continue;
      for (let k = wrapper + 1; k < (names[n + 1] ?? words.length); k++) {
        const word = decodedWord(segment, k);
        if (word.includes('=') ? setsRenaming(word) : /[$`]/.test(word)) return true;
      }
    }
    const at = names.at(-1)!;
    const name = words[at];
    const operands = Array.from({ length: words.length - at - 1 }, (_, n) => decodedWord(segment, at + 1 + n));
    if (name === 'set' && (operands.length === 0 || setsShellOptions(operands))) return true;
    // a shell started with such an option has it from its first line, which its text's own parse does not know
    const inner = innerCommands(words, words);
    if ((inner.texts.length > 0 || inner.stdin !== undefined) && setsShellOptions(operands)) return true;
    // compgen expands `-W`'s words in the shell and runs `-C`'s command and `-F`'s function, which see `$_`
    if (name === 'compgen' && words.slice(at + 1).some((word) => word === undefined || /^-[^-]*[WCF]/.test(word))) return true;
    // `test -v` and `[ -v` evaluate the subscript of the name they test
    if (name === 'test' || name === '[') operands.forEach((word, n) => word === '-v' && n + 1 < operands.length && evaluated.push(testedSubscript(operands[n + 1]!)));
    if (name !== undefined && DECLARATION_BUILTINS.has(name)) {
      const end = operands.findIndex((word) => word === '--' || !/^[-+]/.test(word));
      const options = end < 0 ? operands : operands.slice(0, end);
      const first = end < 0 ? operands.length : operands[end] === '--' ? end + 1 : end;
      // `-p` or no name prints every variable, `_` among them; `-n` makes a name stand for another, `-i` makes assignments arithmetic
      if (first >= operands.length || options.some((option) => /[$`pni]/.test(option.slice(1)))) return true;
      // the parse gives an unquoted compound value (`a=(...)`) as a pattern, so its text is the word as written
      if (operands.slice(first).some((word, n) => setsRenaming(/^[^=]*=\(/.test(segment.rawWords[at + 1 + first + n]!) ? segment.rawWords[at + 1 + first + n]! : word))) return true;
    }
    const builtin = builtinSets(words);
    // a mapfile or readarray callback runs in the shell itself
    if (builtin === 'runs' || (builtin !== undefined && builtin.code.length > 0)) return true;
    if (builtin !== undefined && builtin.names.some(setsRenaming)) return true;
  }
  // a name arithmetic reads evaluates its value as arithmetic too, so a variable the text sets may hold an assignment
  const arithmetic = (body: string, seen: ReadonlySet<string> = new Set()): boolean => /\$\(|`/.test(body) || [...body.matchAll(/[A-Za-z_]\w*/g)].some(([name]) => RENAMING_VARIABLES.has(name)
    || (!seen.has(name) && (sets.get(name) ?? []).some((value) => value === undefined || arithmetic(value, new Set([...seen, name])))));
  return evaluated.some((body) => arithmetic(body)) || [...live.matchAll(DEFAULT_ASSIGNMENT)].some(([, indirect, name]) => indirect === '!' || RENAMING_VARIABLES.has(name!));
}

/**
 * Whether `set`'s words turn on an option that makes later words the shell's own: the history or its expansion (`-H`,
 * `-o history`, `-o histexpand`), which reads earlier lines' words, or `-k` (`-o keyword`), which makes every `NAME=value`
 * word an assignment; a computed option may.
 */
function setsShellOptions(operands: ReadonlyArray<string | undefined>): boolean {
  for (let k = 0; k < operands.length; k++) {
    const word = operands[k];
    if (word === undefined || /^-[^-]*[Hk]/.test(word)) return true;
    if (word === '--' || !/^[-+]/.test(word)) return false;
    // `-o` and `+o`, and a shell's `-O` and `+O`, take the next word as the option's name
    if (/^-[^-]*o/.test(word) && (k + 1 >= operands.length || operands[k + 1] === undefined || /^(?:history|histexpand|keyword)$/.test(operands[k + 1]!))) return true;
    if (/^[-+][^-]*[oO]/.test(word)) k++;
  }
  return false;
}

/** Whether a command name runs cmd, by its file name without case or `.exe`. */
function cmdHost(name: string | undefined): boolean {
  return name !== undefined && name.split(/[\\/]/).at(-1)!.toLowerCase().replace(/\.exe$/, '') === 'cmd';
}

/**
 * Whether a redirection sends standard output or error anywhere but the tool's output or `/dev/null`: a file, or a descriptor
 * other than 1 and 2 (`>&3`), which a later command may read back.
 */
function divertsOutput(redirect: ShellRedirect): boolean {
  const operator = /^(\d*)(>[>|]?|&>>?|>&|<>)$/.exec(redirect.operator);
  if (operator === null) return false;
  const descriptor = operator[1] !== '' ? operator[1] : operator[2] === '<>' ? '0' : '1';
  if (!operator[2]!.startsWith('&') && descriptor !== '1' && descriptor !== '2') return false;
  // `>&2` and `>&-` move or close the stream; a word that is no number names a file both streams go to
  if (operator[2] === '>&' && /^(?:[12]|-)$/.test(redirect.word ?? '')) return false;
  return redirect.word !== '/dev/null';
}

// What reads back the tool's output or the command's own text: the tool's descriptors, and the shell's or a thread's command line.
const TOOL_OUTPUT = /^\/dev\/(?:stdout|stderr|tty|fd\/\d+)$|^\/proc\/[^/]+\/(?:task\/[^/]+\/)?(?:fd\/\d+|cmdline)$/;
const TOOL_OUTPUT_HEADS = ['/dev/stdout', '/dev/stderr', '/dev/tty', '/dev/fd/', '/proc/'];
// The same in text that may be code, read as text: a device or process path other than `/dev/null`, an input duplicated from
// a descriptor other than 0, and the programs that print every process's command line.
const TOOL_OUTPUT_TEXT = /\/dev\b(?!\/null\b)|\bdev\/(?!null\b)|\/proc\b|\bproc\/|<&\s*(?!-|0(?!\d))\S|(?<![\d&])0>&\s*(?!-|0(?!\d))\S|(?<![\w.-])(?:ps|pgrep|pstree|top|htop|btop|atop|procs|wmic|get-ciminstance|get-wmiobject|gcim|gwmi)(?![\w.-])/i;
// The roles of the words `readsToolOutput` judges by the path they name, never as text that may be code.
const NAMING_ROLES: ReadonlySet<string> = new Set(['data', 'path', 'folder']);

/** An absolute path's spelling normalised as text: repeated `/`, `.` and `..` collapsed, `/proc/self/root` as `/`. */
function resolvedSpelling(text: string): string {
  const once = (spelled: string): string => path.posix.normalize(spelled.replace(/\/+/g, '/'));
  return once(pathSpelling(once(text)));
}

/** A folder of this computer as Git Bash spells it on win32 (`C:\a` as `/c/a`), so `..` climbs it as bash does. */
function bashFolder(folder: string): string {
  return process.platform === 'win32' ? folder.replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`).replaceAll('\\', '/') : folder;
}

// The inherited variables besides PATH Git Bash's runtime rewrites at start (msys2-runtime environ.cc `conv_envvars`); the rest keep Windows' form.
const GIT_BASH_PATHS: ReadonlySet<string> = new Set(['HOME', 'SHELL', 'TMPDIR', 'TMP', 'TEMP']);
const GIT_BASH_PATH_LISTS: ReadonlySet<string> = new Set(['ORIGINAL_PATH', 'LD_LIBRARY_PATH']);

/**
 * An inherited variable's value as Git Bash gives it, a path or `;` list respelled in its namespace (`spelled`, so the temp folder
 * as `/tmp`). Undefined for PATH: Git's `bin\bash.exe` puts folders first.
 */
function gitBashValue(name: string, value: string, spelled: (native: string) => string): string | undefined {
  if (name === 'PATH') return undefined;
  if (GIT_BASH_PATHS.has(name)) return spelled(value);
  return GIT_BASH_PATH_LISTS.has(name) ? value.split(';').filter((entry) => entry !== '').map(spelled).join(':') : value;
}

/**
 * Whether a bash text reads the tool's output or its own command line back: docs/invariants.md "Permissions and plan mode"
 * (`readsToolOutput`). `starts`: the folders the text may start in, undefined for one the check cannot name.
 */
function readsToolOutput(command: string, structure: ShellStructure, scan: TextScan, starts: ReadonlyArray<string | undefined>, depth = 0): boolean {
  const asText = (text: string): boolean => [text, text.replace(/["'`]/g, ''), text.replace(/\\([\s\S])/g, '$1')].some((each) => TOOL_OUTPUT_TEXT.test(each));
  if (structure.unparsable || depth > MAX_NESTED_SHELLS) return asText(command);
  const segments: ShellSegment[] = [];
  const redirects: ShellRedirect[] = [...structure.redirects];
  const collect = (parsed: ShellStructure): void => {
    for (const segment of parsed.segments) {
      segments.push(segment);
      redirects.push(...segment.redirects);
      segment.substitutions.forEach(collect);
    }
  };
  collect(structure);
  // a cd's words, and a known command's path and folder words, are judged by what they name, and so are its data words where
  // no command of the text reads printed or stored text back; any other word may be code or a name read back
  const readsPrinted = segments.some((segment) => rereads(segment) || runsCode(segment));
  const named = (segment: ShellSegment): Set<number> => {
    const words = roleWords(segment);
    const { names } = wrapping(words, 'bash');
    const roles = argumentRoles(words, 'bash');
    const cd = CD_COMMANDS.has(segment.words[0]?.toLowerCase() ?? '');
    const judged = (role: string | undefined): boolean => NAMING_ROLES.has(role ?? '') && !(readsPrinted && role === 'data');
    return new Set(segment.words.flatMap((_, k) => (!names.includes(k) && (cd || judged(roles?.roles[k])) ? [k] : [])));
  };
  const spans = structure.segments.flatMap((segment) => [...named(segment)].map((k): readonly [number, number] => [segment.offsets[k]!, segment.offsets[k]! + segment.rawWords[k]!.length]));
  const files = [...structure.redirects, ...structure.segments.flatMap((segment) => segment.redirects)].filter((target) => target.kind === 'file');
  if (asText(unread(command, [...spans, ...files.map((target): readonly [number, number] => [target.offset, target.offset + target.raw.length])]))) return true;
  if (segments.some((segment) => {
    const judged = named(segment);
    return writtenOf(segment).some((word, k) => word !== undefined && !judged.has(k) && asText(word));
  })) return true;
  const dup = (target: ShellRedirect): boolean => {
    const operator = /^(\d*)([<>])&$/.exec(target.operator);
    return operator !== null && (operator[2] === '<' || operator[1] === '0') && target.word !== '0' && target.word !== '-';
  };
  if (redirects.some(dup)) return true;
  // each text a word may be, undefined where a part of it is computed, with its literal head
  const texts = (word: string | undefined, template: readonly ShellPart[] | undefined, pattern: string | undefined): Array<{ readonly known?: string; readonly head: string }> => {
    if (word !== undefined) return [{ known: word, head: word }];
    // a pattern's text from its first live character on may be any text
    const spelled = patternOf(pattern);
    const live = template === undefined ? liveAt(spelled, '*?[{') : spelled.length;
    const text = live < spelled.length ? `${patternLiteral(spelled.slice(0, live))}$()` : decodedText(word, template, pattern);
    return (scan.readings(text, { text: false }) ?? ['$()']).map((reading) => {
      const known = reading.includes(UNREAD_TEXT) ? undefined : scan.literal(reading);
      const computed = reading.split('').findIndex((char) => char === '$' || char === '`' || char === UNREAD_TEXT);
      return known !== undefined ? { known, head: known } : { head: computed < 0 ? reading : reading.slice(0, computed) };
    });
  };
  const absolute = (text: string): boolean => /^(?:\/|[A-Za-z]:[\\/])/.test(text);
  // the folders the shell may be in, each cd's target joined to every folder reached before it; a CDPATH, or more than
  // MAX_BASES folders, makes a relative target one the check cannot name
  const folders = new Set(starts);
  const cdPath = scan.settingOf('CDPATH') !== undefined;
  const reach = (targets: ReadonlyArray<{ readonly known?: string | undefined }>): void => {
    const before = [...folders];
    for (const { known } of targets) {
      if (known !== undefined && absolute(known)) folders.add(resolvedSpelling(bashFolder(known)));
      else for (const folder of before) folders.add(known === undefined || folder === undefined || cdPath || folders.size > MAX_BASES ? undefined : resolvedSpelling(`${folder}/${known}`));
    }
  };
  for (const segment of segments) {
    for (const folder of wrapping(roleWords(segment), 'bash').folders) reach(folder === undefined ? [{}] : texts(folder, undefined, undefined));
    const first = segment.words[0]?.toLowerCase();
    if (first === 'popd') reach([{}]);
    if (first === undefined || !CD_COMMANDS.has(first)) continue;
    // a cd's options come before its folder; `-` is the folder it left, and no folder the home
    const at = segment.words.findIndex((word, k) => k > 0 && (word === undefined || word === '-' || !word.startsWith('-') || segment.words[k - 1] === '--'));
    if (at < 0) reach([{ known: scan.literal('~') }]);
    else reach(segment.words[at] === '-' ? [{}] : texts(segment.words[at], segment.templates[at], segment.patterns[at]));
  }
  // a computed head may be any absolute path, and a relative one is joined to each folder
  const headNames = (head: string): boolean => TOOL_OUTPUT_HEADS.some((tool) => tool.startsWith(head) || resolvedSpelling(head).startsWith(tool));
  const names = (word: string | undefined, template: readonly ShellPart[] | undefined, pattern: string | undefined): boolean => texts(word, template, pattern).some(({ known, head }) => {
    if (known === undefined && (head === '' || absolute(head))) return headNames(head === '' ? head : resolvedSpelling(bashFolder(head)));
    if (known !== undefined && absolute(known)) return TOOL_OUTPUT.test(resolvedSpelling(bashFolder(known)));
    // a relative path after a cd into a folder the check cannot spell may be any path
    return [...folders].some((folder) => folder === undefined || (known === undefined ? headNames(resolvedSpelling(`${folder}/${head}`)) : TOOL_OUTPUT.test(resolvedSpelling(`${folder}/${known}`))));
  });
  // shell text a command runs starts in each folder the shell may be in, or in the folders its host names
  const nested = segments.some((segment) => innerCommands(roleWords(segment), writtenOf(segment)).texts.some((text) => {
    if (text.undecided === true || text.dialect !== undefined || text.flavor !== undefined) return false;
    const hosted = text.unknownFolder ? [undefined] : (text.folders ?? []).map((folder) => (folder === undefined ? undefined : texts(folder, undefined, undefined)[0]?.known));
    const inner = hosted.length > 0 ? hosted.flatMap((folder) => (folder !== undefined && absolute(folder) ? [resolvedSpelling(bashFolder(folder))] : [...folders].map((each) => (folder === undefined || each === undefined ? undefined : resolvedSpelling(`${each}/${folder}`))))) : [...folders];
    return readsToolOutput(text.text, parseShellStructure(text.text, MAX_PARSED_COMMAND_LENGTH), scan, inner, depth + 1);
  }));
  return nested || redirects.some((target) => target.kind === 'file' && target.operator.includes('<') && names(target.word, target.template, target.pattern))
    || segments.some((segment) => {
      const roles = argumentRoles(roleWords(segment), 'bash');
      return segment.words.some((word, k) => (roles === undefined || roles.roles[k] === 'path') && names(word, segment.templates[k], segment.patterns[k]));
    });
}

/** A segment's words with each computed one as its parts' text, which `innerCommands` reads shell text from. */
function writtenOf(segment: ShellSegment): Array<string | undefined> {
  return segment.words.map((word, k) => word ?? (segment.templates[k] !== undefined ? templateText(segment.templates[k]!) : undefined));
}

// The commands that write the files their words name, which may be a hook or configuration git runs.
const FILE_WRITERS: ReadonlySet<string> = new Set(['tee', 'cp', 'mv', 'ln', 'install', 'dd', 'rsync', 'sed', 'patch']);
// The roles-table commands an option makes open each name a file or their input lists (`file -f -`, `wc --files0-from=-`), any abbreviation of a long one included.
const NAMES_FROM: ReadonlyMap<string, { readonly short: RegExp; readonly long: readonly string[] }> = new Map([
  ['file', { short: /^-[^-]*f/, long: ['files-from'] }],
  ...['wc', 'du'].map((name): [string, { short: RegExp; long: string[] }] => [name, { short: /(?!)/, long: ['files0-from'] }]),
]);

/**
 * Whether a command takes text another printed or stored: shell text, code xargs makes of its input, or a shell's standard
 * input; for find through the words xargs adds to its own, which may be `-exec` and what it runs, else only through the
 * commands its `-exec`, `-execdir`, `-ok` and `-okdir` run, and as paths its `-files0-from`; as paths a `NAMES_FROM` option;
 * otherwise a command the roles table does not know, or one with a code or shell role or standard input.
 * `asCode`: only where it runs that text, so a wrapper's command (`xargs cat`) is judged alone.
 */
function takesPrinted(words: ReadonlyArray<string | undefined>, written: ReadonlyArray<string | undefined>, asCode: boolean): boolean {
  const inner = innerCommands(words, written);
  if (inner.texts.length > 0 || (inner.input?.length ?? 0) > 0 || inner.stdin !== undefined) return true;
  const { names } = wrapping(words, 'bash');
  const program = names.at(-1)!;
  const fileName = (k: number): string | undefined => words[k]?.split(/[\\/]/).at(-1)?.replace(/\.exe$/i, '');
  const name = fileName(program);
  if (name === 'find') {
    if (names.slice(0, -1).some((k) => fileName(k) === 'xargs')) return true;
    return inner.commands.some((command) => takesPrinted(command.words, command.words, asCode)) || (!asCode && words.some((word) => word === undefined || /^-files0-from(?:=|$)/.test(word)));
  }
  const listed = name === undefined ? undefined : NAMES_FROM.get(name);
  if (!asCode && listed !== undefined && words.slice(program + 1).some((word) => word === undefined || listed.short.test(word) || listed.long.some((option) => option.startsWith(/^--([\w-]+)/.exec(word)?.[1] ?? '\0')))) return true;
  const roles = argumentRoles(asCode ? words.slice(program) : words, 'bash');
  return roles === undefined || roles.stdin === 'code' || roles.stdin === 'shell' || roles.roles.some((role) => role === 'code' || role === 'shell');
}

/** Whether a command is no cd and may take text another printed (`takesPrinted`), a substitution making words of it included. */
function takesText(segment: ShellSegment, asCode: boolean): boolean {
  if (!asCode && segment.substitutions.length > 0) return true;
  const first = segment.words[0];
  if (segment.words.length === 0 || (first !== undefined && CD_COMMANDS.has(first.toLowerCase()))) return false;
  return takesPrinted(roleWords(segment), writtenOf(segment), asCode);
}

/** Whether a command may read text another printed or stored back as a path (`takesText`). */
function rereads(segment: ShellSegment): boolean {
  return takesText(segment, false);
}

/** Whether a command may run text another printed or stored as code (`takesText`). */
function runsCode(segment: ShellSegment): boolean {
  return takesText(segment, true);
}

/** Whether a command can neither make, move nor remove a file: a cd, or one whose every word is printed data. */
function leavesFilesAlone(segment: ShellSegment): boolean {
  if (segment.substitutions.length > 0) return false;
  const first = segment.words[0];
  if (segment.words.length === 0 || (first !== undefined && CD_COMMANDS.has(first.toLowerCase()))) return true;
  const roles = argumentRoles(roleWords(segment), 'bash');
  return roles !== undefined && roles.roles.every((role, k) => k === 0 || role === 'data');
}

/**
 * What makes a command's standard input one rg searches (a file, a pipe or a socket): undefined where it may be none, else the
 * files its `<` reads, which must be regular files where it opens them (`TextScan.wordUnlessFiles`). A pipe, a here-string and
 * a heredoc feed it whatever they hold; a `<` from a device or a folder, a closed or moved descriptor, or a computed target
 * may not. The files are judged before the command runs, so only a whole text (`top`) that changes no file may read one.
 */
function readableStdin(segment: ShellSegment, segments: readonly ShellSegment[], top: boolean): string[] | undefined {
  const files: string[] = [];
  const stdinRedirects = segment.redirects.filter((target) => /^0?</.test(target.operator));
  for (const target of stdinRedirects) {
    if (target.kind === 'string') continue;
    const written = target.word ?? (target.template !== undefined ? templateText(target.template) : undefined);
    if (!/^0?<$/.test(target.operator) || written === undefined) return undefined;
    files.push(written);
  }
  if (!segment.pipesIn && stdinRedirects.length === 0 && !segment.heredocs.some((doc) => /^0?<</.test(doc.operator))) return undefined;
  if (files.length > 0 && (!top || !segments.every((other) => (other === segment ? other.substitutions.length === 0 : leavesFilesAlone(other))))) return undefined;
  return files;
}

// An array subscript the readings place, one nested subscript deep.
const SUBSCRIPT = String.raw`\[(?:[^\][]|\[[^\][]*\])*\]`;
// A `${...}` that may give its word (`-`, `=`, `+`, each also after `:`) or its value (`?`): a name, an element, positional
// digits, `@`, `*` or `#`, any of them after the `!` of indirection. `DEFAULT_ASSIGNMENT` matches its assigning forms.
const DEFAULT_FORM = new RegExp(String.raw`\$\{(!?)([A-Za-z_]\w*(?:${SUBSCRIPT})?|\d+|[@*#])(:?[-=+?])`, 'y');
// A form bash may read the same way that `DEFAULT_FORM` does not place: another special parameter, or a deeper subscript.
const UNPLACED_FORM = new RegExp(String.raw`\$\{!?(?:[?$!-]:?[-=+?]|[A-Za-z_]\w*(?!${SUBSCRIPT})\[)`, 'y');
// A form's word with none of these and no leading `-`, standing as a word of its own, is a bare word. Past the readings' bounds,
// such forms whose value the scan cannot read are read as one group, all words or all values (`defaultWordReadings`).
const PATH_CHARACTERS = /[/\\~$`.*?[]/;
// Variables bash unsets at start when not interactive, whatever it inherits.
const NONINTERACTIVE_UNSET = /^PS[12]$/;
// The readings one decision reads at most (`defaultWordReadings`), each a full parse on Core's thread; past it, undecided.
const MAX_DEFAULT_READINGS = 64;
// The characters those readings hold together at most, as each reading is a full re-parse; past it, undecided.
const MAX_DEFAULT_READING_LENGTH = 2 * MAX_PARSED_COMMAND_LENGTH;

interface DefaultForm {
  readonly start: number;
  readonly end: number;
  /** As written after `${`, its `!` included: `A`, `A[0]`, `1`, `@`, `!n`. */
  readonly parameter: string;
  readonly op: string;
  readonly word: string;
}

/**
 * Every form of bash `text` that `DEFAULT_FORM` matches, with its word as written up to the `}` bash closes it at, in quotes,
 * comments and heredoc bodies too, where bash never expands it; there it may close past a real form, which its word then holds.
 * One no `}` closes is left out, as bash runs nothing from it on. Undefined for a form `UNPLACED_FORM` matches, and for a second
 * form left open, since each one left open is read to the end of the text.
 */
function defaultForms(text: string): DefaultForm[] | undefined {
  const forms: DefaultForm[] = [];
  let open = false;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') {
      i++;
      continue;
    }
    if (text[i] !== '$' || text[i + 1] !== '{') continue;
    UNPLACED_FORM.lastIndex = i;
    if (UNPLACED_FORM.test(text)) return undefined;
    DEFAULT_FORM.lastIndex = i;
    const head = DEFAULT_FORM.exec(text);
    if (!head) continue;
    const end = closingBrace(text, i + 1);
    if (end < 0) {
      if (open) return undefined;
      open = true;
      continue;
    }
    forms.push({ start: i, end: end + 1, parameter: head[1]! + head[2]!, op: head[3]!, word: text.slice(i + head[0].length, end) });
    i = end;
  }
  return forms;
}

/**
 * The texts bash `text` may run once each `DEFAULT_FORM` gives its word, nothing or its parameter's value: by a name's inherited
 * value where neither this text nor the command around it may set it, no wrapper may have dropped it (`TextScan.inheritedUnknown`),
 * bash does not set or unset it itself and the value tells (an inherited empty value reads as unset), else each way, every
 * combination where it fits the readings' bounds and else the groupable bare words' forms together (`PATH_CHARACTERS`); a word
 * holding `${` also where its form never gives it. A leading `~` of the word is
 * the shell's HOME, in quotes too, where bash keeps it.
 * An assigning form's reading also sets its name to the word, quotes removed as bash removes them, before the command it is in
 * (`commandStart`). Undefined past `budget` readings or where `defaultForms` is; `[text]` where it holds none.
 */
function defaultWordReadings(text: string, structure: ShellStructure, scan: TextScan, budget: number): string[] | undefined {
  const forms = defaultForms(text);
  if (forms === undefined) return undefined;
  if (forms.length === 0) return [text];
  // each form's texts, the value's first; `groupable`: a bare word's form whose value the scan cannot read
  const groupable: boolean[] = [];
  const choices = forms.map((form, k) => {
    const word = /^~(?=$|\/)/.test(form.word) ? `\${HOME}${form.word.slice(1)}` : form.word;
    const colon = form.op.startsWith(':');
    const kind = form.op.slice(-1);
    const own = `\${${form.parameter}}`;
    const name = /^[A-Za-z_]\w*$/.test(form.parameter) ? form.parameter : undefined;
    const value = name === undefined ? undefined : scan.inheritedValue(name);
    const known = name !== undefined && !scan.inheritedUnknown && !SHELL_SET_VARIABLE.test(name) && !BASH_UNREAD.test(name) && !NONINTERACTIVE_UNSET.test(name)
      && !scan.assigns(name) && text.split(new RegExp(`\\b${name}\\b`)).length - 1 <= 1 && (colon || value !== undefined);
    const set = value !== undefined && value !== '';
    const alone = /^[\s=;&|(<>"']?$/.test(text[form.start - 1] ?? '') && /^[\s;&|)<>"']?$/.test(text[form.end] ?? '');
    groupable[k] = kind !== '?' && !known && alone && !PATH_CHARACTERS.test(word) && !word.startsWith('-') && name !== undefined && scan.computesValue(name);
    const options = kind === '?' ? [own] : known ? [kind === '+' ? (set ? word : '') : set ? own : word] : [kind === '+' ? '' : own, word];
    // a form read where bash expands nothing may close past a real form, which then only its word holds
    return form.word.includes('${') && !options.includes(word) ? [...options, word] : options;
  });
  // where an assigning form's assignment goes: before its command, past any form that spans that command's start
  const assignedAt = new Map<number, number>();
  const assignment = (k: number): number => {
    if (!assignedAt.has(k)) {
      const start = commandStart(structure, forms[k]!.start);
      assignedAt.set(k, forms.find((other) => other.start < start && start < other.end)?.end ?? start);
    }
    return assignedAt.get(k)!;
  };
  // `grouped` forms are read together, every one its value and then every one its word; each other form each way
  const readingsOf = (grouped: readonly boolean[]): string[] | undefined => {
    const groups = grouped.includes(true) ? 2 : 1;
    if (groups * choices.reduce((count, options, k) => count * (grouped[k] ? 1 : options.length), 1) > budget) return undefined;
    let picks: number[][] = Array.from({ length: groups }, (_, group) => forms.map((_, k) => (grouped[k] ? group : 0)));
    forms.forEach((_, k) => {
      if (!grouped[k]) picks = picks.flatMap((pick) => choices[k]!.map((_, n) => pick.map((at, j) => (j === k ? n : at))));
    });
    return [...new Set(picks.map(assembled))];
  };
  const assembled = (pick: readonly number[]): string => {
    // each edit replaces `text` from `at` to `end`; an assignment replaces nothing, and goes before a form at its offset
    const edits = forms.flatMap((form, k) => {
      const choice = choices[k]![pick[k]!]!;
      const replaced = { at: form.start, end: form.end, text: choice };
      const name = /^[A-Za-z_]\w*(?:\[|$)/.test(form.parameter) ? form.parameter : undefined;
      if (name === undefined || !form.op.endsWith('=') || choice === `\${${name}}`) return [replaced];
      return [{ at: assignment(k), end: assignment(k), text: `${name}=${assignedWord(choice)}; ` }, replaced];
    }).sort((a, b) => a.at - b.at || Number(b.end === b.at) - Number(a.end === a.at));
    let reading = '';
    let at = 0;
    for (const edit of edits) {
      reading += text.slice(at, edit.at) + edit.text;
      at = edit.end;
    }
    return reading + text.slice(at);
  };
  // every combination where it fits both bounds; past them the groupable forms read together: a mixed reading's values are unknown
  // and its words bare names, which the check places in no folder an unknown value leads to (`resolveExpanded`)
  const every = readingsOf(forms.map(() => false));
  if (every !== undefined && every.reduce((sum, reading) => sum + reading.length, 0) <= MAX_DEFAULT_READING_LENGTH - scan.defaultReadingLength) return every;
  return readingsOf(groupable);
}

/** Where the top-level command holding offset `at` of the parsed text starts; 0 where none holds it (a comment). */
function commandStart(structure: ShellStructure, at: number): number {
  for (const segment of structure.unparsable ? [] : structure.segments) {
    const spans = segmentSpans(segment);
    if (spans.length === 0) continue;
    const start = Math.min(...spans.map(([from]) => from));
    if (start <= at && at < Math.max(...spans.map(([, to]) => to))) return start;
  }
  return 0;
}

/** Where a top-level segment's own text lies in the parsed text: its words, substitutions included, assignments, redirections and heredoc bodies. */
function segmentSpans(segment: ShellSegment): Array<readonly [number, number]> {
  return [
    ...segment.offsets.map((offset, k) => [offset, offset + segment.rawWords[k]!.length] as const),
    ...segment.assignments.map(({ offset, name, append, raw }) => [offset, offset + name.length + (append ? 2 : 1) + (raw?.length ?? 0)] as const),
    ...segment.redirects.map(({ offset, raw }) => [offset, offset + raw.length] as const),
    ...segment.heredocs.map(({ offset, body }) => [offset, offset + body.length] as const),
  ];
}

/** `word` as an assignment's value, which bash gives the text the unquoted word gives: each blank or operator outside its quotes and expansions quoted. */
function assignedWord(word: string): string {
  let value = '';
  for (let i = 0; i < word.length; i++) {
    const ch = word[i]!;
    const end = ch === '\\' ? i + 1 : ch === "'" ? word.indexOf("'", i + 1) : ch === '"' ? closingDoubleQuote(word, i) : expansionEnd(word, i);
    if (end > i) {
      value += word.slice(i, end + 1);
      i = end;
    } else value += /[\s;&|<>()]/.test(ch) ? `"${ch}"` : ch;
  }
  return value;
}

/**
 * A bash text into `scan`: each parsed word by its command's role (`argumentRoles`), code given to a shell parsed in turn,
 * and as free text everything no role read. `mayExempt`: what the text prints reaches no other command, so a word its
 * command prints and never opens (`echo`, a commit message) is left unread. `names`: no text around this one may change
 * which program a command name runs. `input`: the texts the shell's standard input may hold, undefined where unknown; the
 * shell tools start theirs with none.
 */
function bashText(command: string, scan: TextScan, mayExempt: boolean, names: boolean, depth: number, input: readonly string[] | undefined = []): void {
  // a longer text, a default form's reading included, is more than the parse reads
  if (depth > MAX_NESTED_SHELLS || command.length > MAX_PARSED_COMMAND_LENGTH) {
    scan.undecided = true;
    return;
  }
  const structure = parseShellStructure(command, MAX_PARSED_COMMAND_LENGTH);
  // bash runs a text nested that deep, which the free-text reading of an unparsable one does not decode
  if (structure.tooDeep) {
    scan.undecided = true;
    return;
  }
  markInheritedUses(command, structure, scan);
  // The parse reads `${NAME:-word}` as one computed part; each text it may give is read too, so the stricter verdict stands.
  const readings = defaultWordReadings(command, structure, scan, MAX_DEFAULT_READINGS - scan.defaultReadings);
  if (readings === undefined) {
    scan.undecided = true;
    return;
  }
  if (readings.length !== 1 || readings[0] !== command) {
    scan.defaultReadings += readings.length;
    scan.defaultReadingLength += readings.reduce((sum, reading) => sum + reading.length, 0);
    if (scan.defaultReadingLength > MAX_DEFAULT_READING_LENGTH) {
      scan.undecided = true;
      return;
    }
    for (const reading of readings) scan.inCdScope(() => bashText(reading, scan, mayExempt, names, depth, input));
  }
  parsedBashText(command, structure, scan, mayExempt, names, depth, input);
}

/** `bashText` of one text as the parse reads it, its inherited uses marked. */
function parsedBashText(command: string, structure: ShellStructure, scan: TextScan, mayExempt: boolean, names: boolean, depth: number, input: readonly string[] | undefined): void {
  const segments: ShellSegment[] = [];
  const redirects: ShellRedirect[] = [];
  const loops: ShellLoop[] = [];
  const collect = (parsed: ShellStructure): void => {
    redirects.push(...parsed.redirects);
    loops.push(...parsed.loops);
    for (const segment of parsed.segments) {
      segments.push(segment);
      redirects.push(...segment.redirects);
      segment.substitutions.forEach(collect);
    }
  };
  collect(structure);
  // only a parse of the whole text tells which program a command name runs, so a function, an alias or PATH may change it
  const named = names && !structure.unparsable && !renamesCommands(command, structure);
  const exempting = named && mayExempt;
  // only a top-level segment's offsets are the text's own
  const own = new Set(structure.unparsable ? [] : structure.segments);
  const ownRedirects = new Set(structure.unparsable ? [] : [...structure.redirects, ...structure.segments.flatMap((segment) => segment.redirects)]);
  // whether another command may read a statement's printed or stored text back as a path; its own substitutions run before it prints
  const readsBack = (segment: ShellSegment): boolean => {
    const before = new Set<ShellSegment>();
    const collectBefore = (parsed: ShellStructure): void => {
      for (const inner of parsed.segments) {
        before.add(inner);
        inner.substitutions.forEach(collectBefore);
      }
    };
    segment.substitutions.forEach(collectBefore);
    return segments.some((other) => other !== segment && !before.has(other) && (rereading.has(other) || coding.has(other)));
  };
  // no compound command sends what its commands print to a file
  const quiet = !structure.redirects.some(divertsOutput) && !segments.some((segment) => segment.words.length === 0 && segment.redirects.some(divertsOutput));
  const read: Array<readonly [number, number]> = [];
  // less runs a LESSOPEN or LESSCLOSE command with each file it opens, also with no terminal
  const preprocessors: string[] = [];
  const assigned = (name: string, value: string | undefined, template?: readonly ShellPart[], append = false): void => {
    if (value !== undefined) scan.assign(name, value, append);
    // `X+=` adds to a value this text may not give, so a program reads it as unknown
    scan.set(name, append ? undefined : value ?? (template === undefined ? undefined : templateText(template)));
    const given = value !== undefined ? { literal: value } : template !== undefined ? { written: templateText(template) } : undefined;
    scan.assignValue(name, append && given !== undefined ? { appended: given } : given);
    if (value !== undefined && /^LESS(?:OPEN|CLOSE)$/.test(name)) preprocessors.push(value.replace(/^[\s|-]+/, ''));
  };
  // a `for` header whose list the parse itemised gives its variable each item in turn, which its own words open nothing of
  const itemized = new Map<ShellSegment, ShellLoop>();
  const itemize = (parsed: ShellStructure): void => {
    for (const loop of parsed.loops) if (loop.header !== undefined && loop.items !== undefined) itemized.set(parsed.segments[loop.header]!, loop);
    for (const segment of parsed.segments) segment.substitutions.forEach(itemize);
  };
  itemize(structure);
  for (const segment of segments) {
    for (const assignment of segment.assignments) {
      const loop = itemized.get(segment);
      if (loop === undefined || assignment.raw !== undefined || assignment.name !== loop.variable) {
        assigned(assignment.name, assignment.value, assignment.template, assignment.append);
        continue;
      }
      scan.set(assignment.name, undefined);
      for (const item of loop.items!) scan.assignValue(assignment.name, item.length === 1 && typeof item[0] === 'string' ? { literal: item[0] } : { written: templateText(item) });
    }
    // a wrapper's `NAME=value` words (`env LESSOPEN=x less f`) set the command's environment too
    const words = roleWords(segment);
    const command = wrapping(words, 'bash').names.at(-1)!;
    for (const word of words.slice(1, command)) {
      const preprocessor = word === undefined ? null : /^LESS(?:OPEN|CLOSE)=([\s\S]*)$/.exec(word);
      if (preprocessor !== null) preprocessors.push(preprocessor[1]!.replace(/^[\s|-]+/, ''));
    }
    // `export CDPATH=...` and the other declaration builtins assign through their words
    if (segment.words[0] !== undefined && DECLARATION_BUILTINS.has(segment.words[0])) {
      segment.words.forEach((word, k) => {
        const template = segment.templates[k];
        const written = word ?? (template !== undefined ? templateText(template) : undefined);
        const declared = k === 0 || written === undefined ? null : /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(written);
        if (declared !== null) assigned(declared[1]!, declared[2]!);
      });
    }
  }
  for (const text of preprocessors) bashText(text, scan, false, named, depth + 1, undefined);
  // a statement's printed text reaches only the tool unless a channel the text spells out carries it back (docs/permissions.md "Control files")
  const shellFolder = scan.shellFolder();
  const flow = exempting && !readsToolOutput(command, structure, scan, [shellFolder === undefined ? undefined : resolvedSpelling(bashFolder(shellFolder))]);
  const coding = new Set(segments.filter(runsCode));
  const rereading = new Set(segments.filter(rereads));
  // git runs hook and configuration code, which a text that writes a file may plant first
  const programOf = (segment: ShellSegment): string | undefined => segment.words[wrapping(roleWords(segment), 'bash').names.at(-1)!]?.split(/[\\/]/).at(-1)?.replace(/\.exe$/i, '');
  const plants = redirects.some((target) => target.kind === 'file' && writesFile(target) && target.word !== '/dev/null')
    || segments.some((segment) => FILE_WRITERS.has(programOf(segment) ?? '') || (programOf(segment) === 'git' && segment.words.includes('config')));
  if (plants) for (const segment of segments) if (programOf(segment) === 'git') coding.add(segment);
  // with no command running code, every reader is a roles-table command or find, none of which expands `~` or `$NAME` in its own arguments
  const literalData = depth === 0 && named && coding.size === 0;
  // `$(pwd)` is the folder the text starts in where nothing in it may move the shell
  const moves = segments.some((segment) => {
    const name = segment.words[wrapping(roleWords(segment), 'bash').names.at(-1)!];
    return segment.words.length > 0 && (name === undefined || CD_COMMANDS.has(name.toLowerCase()) || name === 'popd');
  });
  const startFolder = moves ? undefined : scan.startFolder();
  // the Bash tool's own text alone hands its words to the programs it starts, whose conversion settings its words give
  const receivers = depth === 0 && named && process.platform === 'win32';
  const bashOpens: ProgramChain | undefined = receivers ? { settings: new Map(), shell: true } : undefined;
  const { inheritedUnknown, homeUnknown } = scan;
  for (const segment of segments) {
    const first = segment.words[0]?.toLowerCase();
    const cd = first !== undefined && CD_COMMANDS.has(first);
    const words = roleWords(segment);
    const writtenWords = writtenOf(segment);
    // a wrapper's command runs in the folders it names (`env -C`), resolved as a cd's, and in a home it logs in to
    const wrapped = wrapping(words, 'bash');
    // a shell this command starts may lack any inherited variable where a wrapper's word may drop or replace them, or a user
    // switch resets them (sudo's env_reset)
    const drops = words.slice(1, wrapped.names.at(-1)).map((word, n) => ({ word, at: n + 1 })).filter(({ word }) => word === undefined || DROPS_INHERITED.test(word));
    scan.inheritedUnknown = inheritedUnknown || wrapped.user !== undefined || drops.length > 0;
    // a user switch sets the home its words give, so only a wrapper after it may drop HOME
    scan.homeUnknown = homeUnknown || drops.some(({ word, at }) => (wrapped.user === undefined || at >= wrapped.userAt) && (word === undefined || !/^[A-Za-z_]\w*\+?=/.test(word) || /^HOME\+?=/.test(word)));
    for (const folder of wrapped.folders) scan.word(folder ?? '$()', { cd: true });
    for (const login of wrapped.logins) scan.withHomes([scan.loginHome(login)], () => scan.word('~', { cd: true }));
    for (const file of wrapped.writes) scan.word(file, {});
    const readings = commandReadings(segment, words, scan, startFolder);
    const inners = readings.map((reading) => innerCommands(reading.words, reading.written));
    // `nestedText` parses and judges the shell words of a command that runs only plain bash text, so they are not read raw again
    const parsesShell = inners.length > 0 && inners.every((inner) => inner.texts.length > 0 && inner.texts.every((text) => text.undecided !== true && text.dialect === undefined && text.flavor === undefined));
    // cmd walks nothing itself: `cmdText` judges each command of the line it runs as the walker it is
    const runsCmdLine = cmdHost(segment.words[wrapped.names.at(-1)!]) && inners.length > 0 && inners.every((inner) => inner.texts.some((text) => text.dialect === 'cmd' && text.undecided !== true));
    // the arguments rg's configuration file and grep's GREP_OPTIONS add before the command's own (`configuredWords`)
    const configured = configuredWords(words, wrapped, scan);
    const shift = (k: number): number => (k > configured.at ? k + configured.added.length : k);
    const roles = argumentRoles(configured.words, 'bash');
    const follows = !runsCmdLine && commandFollows(configured.words, 'bash', wrapped);
    const printsBack = segment.pipesOut || readsBack(segment);
    // what this command prints or stores is text where its output reaches only the tool, or where a pipe or stored text meets no command that reads it back
    const reaches = flow && own.has(segment) && !wrapped.captures;
    const keeps = roles?.keeps === true || coding.has(segment);
    const diverted = !quiet || segment.redirects.some(divertsOutput);
    // a command that stores its text and runs code it may have been given (git's hooks) reads that text back itself
    const rereadsOwn = roles?.keeps === true && coding.has(segment);
    const exempt = reaches && !diverted && !rereadsOwn && (!(segment.pipesOut || keeps) || !readsBack(segment));
    // a listing prints names, never contents, so a file it writes is text too while no command reads it back
    const listing = reaches && (!(segment.pipesOut || keeps || diverted) || !readsBack(segment)) && segment.assignments.length === 0 && LISTERS.has(segment.words[0] ?? '');
    const flat = follows && (listing ? !commandListsBelow(configured.words, 'bash', wrapped) : roles?.shallow === true);
    const below: WordOptions = listing ? { shallow: true, lists: true, follows, flat } : roles?.shallow ? { shallow: true, follows, flat } : { follows };
    const destination = commandDestination(configured.words, 'bash', wrapped);
    // a `cd` with no folder goes to the home
    if (cd && segment.words.slice(1).every((word) => word?.startsWith('-') === true)) scan.word('~', { cd: true, builtin: true });
    // a shell sudo starts expands `$NAME` in the words it is given in the user's environment
    const switched = wrapped.user?.expands === true ? scan.homesOf(wrapped.user) : undefined;
    // a Windows program may match a pattern bash handed it as written itself, as FindFirstFile does
    const program = wrapped.names.at(-1)!;
    const expanding = process.platform === 'win32' && mayExpandWildcards(segment.words[program] ?? '', 'bash');
    const searchString = expanding ? searchStringAt(segment.words, program) : undefined;
    // a word holding xargs' or find's replace string gets each input item, in every reading, a value split before it included
    const replaced = new Map(inners.flatMap((inner, n) => (inner.replaced ?? []).map((word): [number, ReplacedWord] => [readings[n]!.origin[word.k]!, word])));
    const fedInput = replaced.size > 0 || inners.some((inner) => inner.texts.length > 0 || inner.input !== undefined) ? segmentInput(segment, structure, input, scan) : undefined;
    // the conversion settings the words of the programs a path word passes through give the next
    const settings = receivers ? conversionSettings(segment, words, program) : undefined;
    const openedBy = (k: number): WordOptions => {
      // a computed command name may be any program, a wrapper among them
      if (settings === undefined || wrapped.names.some((name) => name < k && segment.words[name] === undefined)) return {};
      // only a known command's path word is read in pieces; an unknown command's words are read as code
      return { program: { settings }, ...(roles !== undefined && k > 0 && k < segment.words.length ? { pieces: destinationWord(destination, shift(k)) } : {}) };
    };
    // the words no role reads, read as code together, so a `cd` and its target stay one text
    const unroled: string[] = [];
    segment.words.forEach((word, k) => {
      const written = writtenWords[k];
      const role = roles?.roles[shift(k)] ?? 'path';
      const value = roles?.values.get(shift(k));
      if (own.has(segment)) read.push([segment.offsets[k]!, segment.offsets[k]! + segment.rawWords[k]!.length]);
      if (role === 'folder') scan.word(value ?? written ?? '$()', { cd: true });
      if (role === 'folder' || (role === 'data' && exempt)) return;
      if ((role === 'code' || role === 'shell') && written !== undefined) {
        if (role === 'code' || !parsesShell) {
          scan.code(written);
          if (value !== undefined) scan.code(value);
        }
        return;
      }
      // a data word may be read back by another program, so only a path word is read as a program gets it
      const opened = role === 'path' ? openedBy(k) : {};
      const options: WordOptions = cd && k > 0 ? { cd: true, builtin: true } : k === 0 ? { ancestors: true, ...opened } : { ancestors: below.shallow !== true, ...below, ...destinationWord(destination, shift(k)), ...opened };
      const login = switched !== undefined && k >= wrapped.userAt;
      if (role === 'data' && literalData && word !== undefined && !login) {
        scan.word(word, { ...options, literal: true });
        scan.pieces(word, { literal: true });
        return;
      }
      const record = (): void => {
        const shown = word === undefined ? { shown: unquoted(segment.rawWords[k] ?? '') } : {};
        const template = segment.templates[k];
        if (written !== undefined && word === undefined && template !== undefined) scan.assignedWord(written, splitsValue(template), { ...options, bareIsName: wrapped.names.includes(k), ...shown });
        else if (written !== undefined) scan.word(written, { ...options, ...(cd && written.startsWith('-') ? { cd: false } : {}), bareIsName: wrapped.names.includes(k), ...shown });
        else scan.patternWord(patternOf(segment.patterns[k]), options);
        const replacing = replaced.get(k);
        if (replacing !== undefined && written !== undefined) for (const text of replacedTexts(written, replacing, fedInput)) scan.word(text, options);
        // an option's attached file (`--file=x`, `-fx`) and a variable a wrapper sets (`env NAME=x`) are paths of their own
        const option = written === undefined ? patternOption(segment.patterns[k]) : undefined;
        if (role === 'path' && option !== undefined) scan.patternWord(option.value, { ancestors: below.shallow !== true, ...below, ...opened });
        else if (role === 'path' && value !== undefined) scan.word(value, { ancestors: below.shallow !== true, ...below, ...opened });
        if (expanding && role === 'path' && k > program && k !== searchString) {
          // bash passes on a pattern that matches nothing as written
          const handed = written !== undefined ? [written] : (braceExpansion(patternOf(segment.patterns[k]), MAX_BRACE_WORDS) ?? []).map(patternLiteral);
          for (const text of handed) if (WINDOWS_WILDCARD.test(scan.literal(text) ?? text)) scan.word(text, { ...options, glob: true, windows: true, ...shown });
        }
      };
      if (switched !== undefined && login && word !== undefined) scan.withHomes(switched, record);
      else record();
      // a known command's path is read as one, which its pieces join (`--file=x`); free text would read it from any folder
      if (role !== 'path' || roles === undefined) unroled.push(decodedWord(segment, k));
      else if (written !== undefined && k > 0) scan.pieces(written, { ...destinationWord(destination, shift(k)), ...(opened.program === undefined ? {} : { program: opened.program, piece: true }) });
    });
    const unroledText = unroled.join(' ');
    scan.code(unroledText, false);
    // a cd's own target is recorded above; reading it again would move the shell twice
    if (!cd) scan.cds(unroledText);
    // the words a configuration adds are no text of the command, so only their roles read them
    configured.added.forEach((added, n) => {
      const k = configured.at + 1 + n;
      if (added !== undefined && roles !== undefined && roles.roles[k] === 'path') scan.word(roles.values.get(k) ?? added, { ancestors: below.shallow !== true, ...below });
    });
    destinationWrites(scan, destination, segment.words.length, (k) => (configured.added.length === 0 ? segment.words[k] : undefined), (k) => {
      if (configured.added.length !== 0) return undefined;
      const template = segment.templates[k];
      if (template !== undefined) return scan.readings(templateText(template), { text: false })?.map((text) => text.replaceAll(UNREAD_TEXT, '$()'));
      // a pattern's text up to its first wildcard or brace, which `literalFolder` reads no further than
      const pattern = patternOf(segment.patterns[k]);
      return [`${patternLiteral(pattern.slice(0, liveAt(pattern, '{*?[')))}*`];
    });
    if (configured.file !== undefined) scan.word(configured.file, {});
    if (roles?.history || roles?.workTree) scan.repository(words.some(namesRepository), roles.workTree && follows);
    const rooted = configured.root ? configured.words : words;
    const root = cd ? undefined : implicitRoot(rooted, 'bash', { stdin: false });
    if (root !== undefined) {
      const stdin = named ? readableStdin(segment, segments, depth === 0) : undefined;
      const walker = openedBy(segment.words.length);
      const options: WordOptions = listing ? { shallow: true, lists: true, follows, flat, ...walker } : { ancestors: true, follows, ...walker };
      // rg searches a readable standard input instead of the folder it runs in
      if (stdin === undefined || implicitRoot(rooted, 'bash', { stdin: true }) !== undefined) scan.word(root, options);
      else scan.wordUnlessFiles(root, stdin, { ancestors: true, follows, ...walker });
    }
    // a mapfile or readarray callback is bash code its own shell runs
    const sets = builtinSets(words);
    if (sets !== undefined && sets !== 'runs') for (const code of sets.code) nestedText({ text: code, user: undefined, unknownFolder: false }, scan, false, named, depth + 1);
    // shell text the command runs, in the folder and with the home its wrappers give it, from each reading of its computed words
    for (const text of inners.flatMap((inner) => inner.texts)) {
      scan.withHomes(scan.homesOf(text.user), () => {
        if (text.unknownFolder) scan.word('$()', { cd: true });
        nestedText(text, scan, exempt, named, depth + 1, fedInput);
      });
    }
    inputCode(inners.flatMap((inner) => inner.input ?? []), fedInput, scan, named, depth);
    for (const command of inners.flatMap((inner) => inner.commands)) {
      // find -execdir's command runs below find's own folders, which find's words already reach
      if (!command.unknownFolder && implicitRoot(command.words, 'bash', { stdin: false }) !== undefined) scan.word('.', { ancestors: true, follows: commandFollows(command.words, 'bash') });
    }
    // a shell host runs its input only where it reads its commands from there (`innerCommands`' `stdin`)
    const stdins = new Set(inners.map((inner) => inner.stdin));
    stdins.delete(undefined);
    const reader = inners.find((inner) => inner.stdinFlavor !== undefined || inner.stdinWords !== undefined) ?? {};
    const runsStdin = (roles?.stdin === 'code' && !inners.some((inner) => inner.host)) || stdins.size > 0;
    for (const doc of segment.heredocs) {
      const body = heredocText(doc);
      stdinText(body, stdins, scan, exempt, named, depth + 1, reader);
      // only a heredoc its command reads as exempt data is no code; a shell given `-c` text hands its input to that text's commands
      if (runsStdin || !(roles?.stdin === 'data' && exempt)) scan.code(body);
      if (own.has(segment)) read.push([doc.offset, doc.offset + doc.body.length]);
    }
    // text echo or printf pipes to a shell or an interpreter is code, as a heredoc's is
    const fed = runsStdin ? pipedText(feederOf(structure, segment), scan) : undefined;
    if (fed === UNKNOWN_PRINT) scan.cannotTell();
    for (const text of fed === UNKNOWN_PRINT ? [] : fed ?? []) {
      stdinText(text, stdins, scan, false, named, depth + 1, reader);
      scan.code(text);
    }
    // what a printer outputs where anything may read it back is paths too, as it decodes it
    if (!exempt) {
      // pwd, dirs, pushd, popd and `cd -` print the folders a cd led to, as `$PWD`, `$DIRSTACK` and `$OLDPWD` expand to them
      const folders = FOLDER_PRINTERS.get(programOf(segment) ?? '') ?? (cd && segment.words.includes('-') ? '${OLDPWD}' : undefined);
      if (folders !== undefined) scan.word(folders, { ancestors: true });
      const printed = printedPaths(segment, scan, printsBack);
      if (printed === UNKNOWN_PRINT) scan.cannotTell();
      // a printer whose every word is literal prints text its readers read as written, as its literal data words are
      const literal = literalData && segment.words.every((word) => word !== undefined) && switched === undefined ? { literal: true } : {};
      for (const text of printed === UNKNOWN_PRINT ? [] : printed ?? []) for (const item of xargsItems([text], undefined) ?? []) scan.word(item, { ancestors: below.shallow !== true, ...below, ...literal });
    }
    // a here-string given to a shell or an interpreter is code
    for (const target of segment.redirects) {
      const written = target.word ?? (target.template !== undefined ? templateText(target.template) : undefined);
      if (target.kind !== 'string' || written === undefined || !runsStdin) continue;
      stdinText(written, stdins, scan, false, named, depth + 1, reader);
      scan.code(written);
    }
    for (const assignment of segment.assignments) {
      if (assignment.value !== undefined) scan.word(assignment.value, { ancestors: true });
      else if (assignment.template !== undefined) scan.word(templateText(assignment.template), { ancestors: true, shown: unquoted(assignment.raw ?? '') });
      // a value the parse gives no text for (a pattern, arithmetic) stays free text
      if (assignment.raw === undefined || (assignment.value === undefined && assignment.template === undefined)) continue;
      scan.code(decodedText(assignment.value, assignment.template, undefined), false);
      if (own.has(segment)) read.push([assignment.offset, assignment.offset + assignment.name.length + (assignment.append ? 2 : 1) + assignment.raw.length]);
    }
  }
  scan.inheritedUnknown = inheritedUnknown;
  scan.homeUnknown = homeUnknown;
  // a list the parse did not itemise (a glob, a brace) gives the `for` variable names on disk no value lists, so its patterns
  // count as paths and stay free text too
  for (const loop of loops) {
    if (loop.items === undefined) for (const pattern of loop.patterns ?? []) scan.patternWord(pattern, { ancestors: true });
    if (!structure.unparsable && loop.items !== undefined && loop.list !== undefined && structure.loops.includes(loop)) read.push(loop.list);
  }
  for (const target of redirects) {
    const written = target.word ?? (target.template !== undefined ? templateText(target.template) : undefined);
    // a here-string's word is data, read as code is
    if (target.kind === 'string') {
      if (written === undefined) continue;
      scan.code(decodedText(target.word, target.template, undefined), false);
      if (ownRedirects.has(target)) read.push([target.offset, target.offset + target.raw.length]);
      continue;
    }
    // bash opens a redirection's file itself
    const options: WordOptions = { ancestors: true, ...(writesFile(target) ? { writes: true } : {}), ...(bashOpens === undefined ? {} : { program: bashOpens }) };
    if (target.word !== undefined) scan.word(target.word, options);
    else if (target.template !== undefined) scan.assignedWord(templateText(target.template), splitsValue(target.template), { ...options, shown: unquoted(target.raw) });
    else scan.patternWord(patternOf(target.pattern), options);
    if (written !== undefined) scan.pieces(written, bashOpens === undefined ? {} : { program: bashOpens, piece: true });
    if (ownRedirects.has(target)) read.push([target.offset, target.offset + target.raw.length]);
  }
  const free = unread(command, read);
  // free text may be code a command the scan does not parse runs, so it is read as code is (`sudo bash -c '...'`)
  scan.code(free, false);
  scan.cds(free);
  if (structure.unparsable) scan.names(command);
}

/**
 * Shell text a command runs into `scan`, read as the shell that runs it reads it, in the folders it starts in; an
 * `-EncodedCommand` value as the text PowerShell decodes it to (base64 of UTF-16LE). Text holding a value the scan cannot
 * read (`UNREAD_TEXT`), or a computed encoded value, leaves the call undecided. `input`: bash text's, as `bashText` takes it.
 */
function nestedText(inner: ShellText, scan: TextScan, mayExempt: boolean, names: boolean, depth: number, input?: readonly string[]): void {
  if (inner.undecided || inner.text.includes(UNREAD_TEXT)) {
    scan.cannotTell();
    return;
  }
  for (const folder of inner.folders ?? []) scan.word(folder ?? '$()', { cd: true });
  if (inner.dialect === undefined) {
    const text = withPositional(inner.text, inner, scan, input);
    scan.withDialect('bash', () => bashText(flavoredText(text, inner.flavor, scan), scan, mayExempt, names, depth, input));
    return;
  }
  if (inner.dialect === 'cmd') {
    for (const line of cmdLines(inner, scan.shell)) cmdText(line, scan, names, depth);
    return;
  }
  const value = inner.encoded ? scan.literal(inner.text) : inner.text;
  if (value === undefined) {
    scan.cannotTell();
    return;
  }
  const text = inner.encoded ? Buffer.from(unmarked(value), 'base64').toString('utf16le') : value;
  scan.withDialect('powershell', () => powershellText(text, scan, mayExempt, names, depth));
}

/**
 * Bash text with its positional parameters read as `words` give them (`TextScan.positionalText`), the starting shell having
 * expanded each word, a word holding xargs' or find's replace string as each item it puts there; `input`: what xargs reads.
 */
function withPositional(text: string, words: PositionalWords, scan: TextScan, input: readonly string[] | undefined): string {
  if (words.positional === undefined) return text;
  const { replacing } = words;
  const args = words.positional.map((word) => {
    const texts = word !== undefined && replacing !== undefined && word.includes(replacing.replace) ? replacedTexts(word, replacing, input) : [word];
    return texts.map((each) => (each === undefined || each.includes(UNREAD_TEXT) ? undefined : scan.literal(each)));
  });
  const items = words.appended === undefined || words.appended.fromFile || input === undefined ? undefined : xargsItems(input, words.appended.delimiter);
  const name = words.shellName === undefined ? undefined : scan.literal(words.shellName);
  return scan.positionalText(text, args, words.appended === undefined ? null : items !== undefined && items.length <= MAX_INPUT_TEXTS ? items : undefined, name);
}

// The builtins that move or replace the positional parameters, or run code that may.
const MOVING_BUILTINS: ReadonlySet<string> = new Set(['shift', 'set', 'eval', 'source', '.']);

/**
 * Where bash text may have changed its positional parameters, or reads others, so a use from there on is computed: after the
 * first command that is `shift`, `set`, `eval` or a sourced file after its wrappers, or a computed command name; anywhere where
 * one is in a substitution or the text loops, or the parse cannot follow the text, such as a function's body. Undefined for none.
 */
function movedFrom(text: string): number | undefined {
  const structure = parseShellStructure(text, MAX_PARSED_COMMAND_LENGTH);
  if (structure.unparsable) return 0;
  const moves = (segment: ShellSegment): boolean => {
    if (segment.words.length === 0) return false;
    const name = segment.words[wrapping(segment.words, 'bash').names.at(-1)!];
    return name === undefined || MOVING_BUILTINS.has(name);
  };
  const inside = (parsed: ShellStructure): boolean => parsed.segments.some((segment) => moves(segment) || segment.substitutions.some(inside));
  if (structure.segments.some((segment) => segment.substitutions.some(inside))) return 0;
  // a command's own words expand before it runs
  const first = structure.segments.find(moves);
  if (first === undefined) return undefined;
  return structure.loops.length > 0 ? 0 : first.offsets.at(-1)! + first.rawWords.at(-1)!.length;
}

// A parameter bash expands to the shell's arguments: `$1`, `${10}`, `$@`, `$*`, `$#`.
const PARAMETER = /\$(?:\{(\d+|[@*#])\}|(\d|[@*#]))/y;

/**
 * Bash text with each parameter `PARAMETER` matches outside single quotes and escapes as `${<prefix><N>}`, `$@` and `$*` as
 * `ALL`, `$#` as `COUNT`; from offset `moved` on, as `${<prefix>MOVED}`.
 */
function renamedParameters(text: string, prefix: string, moved = text.length): string {
  let out = '';
  let quote: string | undefined;
  for (let k = 0; k < text.length; k++) {
    const c = text[k]!;
    if (quote === "'") {
      if (c === "'") quote = undefined;
      out += c;
      continue;
    }
    if (c === '\\' && k + 1 < text.length) {
      out += c + text[++k];
      continue;
    }
    if (c === "'" && quote === undefined) quote = c;
    else if (c === '"') quote = quote === '"' ? undefined : c;
    PARAMETER.lastIndex = k;
    const parameter = c === '$' ? PARAMETER.exec(text) : null;
    if (parameter === null) {
      out += c;
      continue;
    }
    const name = parameter[1] ?? parameter[2]!;
    out += `\${${prefix}${k >= moved ? 'MOVED' : name === '#' ? 'COUNT' : /\d/.test(name) ? String(Number(name)) : 'ALL'}}`;
    k += parameter[0].length - 1;
  }
  return out;
}

// fish's `{$X}` is `$X`.
const FISH_BRACED = /\{\$([A-Za-z_]\w*)\}/g;
// fish's `$$X` is the variable X names, where bash reads the process ID and the text `X`.
const FISH_INDIRECT = /\$\$+[A-Za-z_]\w*/g;
// What bash reads as text: fish's and csh's `$X[1]`, and csh's `$?X`, `$#X` and `$%X`.
const INDEXED_VARIABLE = /\$\{?[A-Za-z_]\w*\}?\[[^\]]*\]|\$[?#%][A-Za-z_]\w*/g;
// A csh variable with modifiers that keep or drop parts of its value, after its name or inside its braces (`$X:h`, `${X:t:r}`), which bash reads as text.
const CSH_MODIFIED = /\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*)(?::[ag]*[htreqxul])+|\$\{[A-Za-z_]\w*(?::[ag]*[htreqxul])+\}/g;
// A csh modifier that substitutes text (`$X:s/a/b/`, `${X:gs/a/b/}`, `$X:&`), which the scan does not read.
const CSH_SUBSTITUTED = /\$\{?[A-Za-z_]\w*\}?(?::[ag]*[htreqxul])*:[ag]*[s&]/;

/**
 * csh's, tcsh's or fish's text as bash text (`ShellText.flavor`): a variable a word of it names bare (`set X`, `setenv X`,
 * `@ X`, `foreach X`) may hold any value (`TextScan.computes`), the forms bash does not share are computed parts (`$(:)`),
 * and fish's `(cmd)` is bash's `$(cmd)`.
 */
function flavoredText(text: string, flavor: ShellFlavor | undefined, scan: TextScan): string {
  if (flavor === undefined) return text;
  for (const [, name] of text.matchAll(/\$\{?([A-Za-z_]\w*)/g)) {
    if (new RegExp(`(?<![$\\w{])${name}(?!\\w)`).test(text)) scan.computes(name!);
  }
  let read = (flavor === 'fish' ? fishSubstitutions(text).replace(FISH_INDIRECT, '$(:)').replace(FISH_BRACED, '$${$1}') : text).replace(INDEXED_VARIABLE, '$(:)');
  if (flavor === 'csh') {
    if (CSH_SUBSTITUTED.test(read)) scan.cannotTell();
    read = read.replace(CSH_MODIFIED, '$(:)');
  }
  return read;
}

/** fish text with each unquoted `(` that opens a command substitution written as bash's `$(`. */
function fishSubstitutions(text: string): string {
  let out = '';
  let quote: string | undefined;
  for (let k = 0; k < text.length; k++) {
    const c = text[k]!;
    if (c === '\\' && k + 1 < text.length) {
      out += c + text[++k];
    } else if (quote !== undefined) {
      if (c === quote) quote = undefined;
      out += c;
    } else {
      if (c === "'" || c === '"') quote = c;
      out += c === '(' && text[k - 1] !== '$' ? '$(' : c;
    }
  }
  return out;
}

/**
 * Text a shell's standard input runs, in each shell `stdins` holds that reads it; `reader`: bash's reader is csh or fish
 * (`stdinFlavor`), and the positional parameters it gives the text (`stdinWords`).
 */
function stdinText(text: string, stdins: ReadonlySet<ShellKind | 'cmd' | undefined>, scan: TextScan, mayExempt: boolean, names: boolean, depth: number, reader: { readonly stdinFlavor?: ShellFlavor; readonly stdinWords?: PositionalWords }): void {
  // a command of text bash reads from its input reads the rest of that input
  if (stdins.has('bash')) scan.withDialect('bash', () => bashText(flavoredText(withPositional(text, reader.stdinWords ?? {}, scan, [text]), reader.stdinFlavor, scan), scan, mayExempt, names, depth, [text]));
  if (stdins.has('powershell')) scan.withDialect('powershell', () => powershellText(text, scan, mayExempt, names, depth));
  // cmd reading its input runs each line as a command
  if (stdins.has('cmd')) for (const line of text.split(/\r?\n/)) if (line.trim() !== '') cmdText(`/d /c ${line}`, scan, names, depth);
}

/** A heredoc's body as the command reads it: bash reads an unquoted body's `\\`, `\$`, `` \` `` and line continuations first. */
function heredocText(doc: ShellHeredoc): string {
  return doc.quoted ? doc.body : doc.body.replace(/\\\n/g, '').replace(/\\([\\$`])/g, '$1');
}

/**
 * The texts a command's standard input may hold: its heredocs and here-strings and the text echo or printf pipes to it, else
 * the text's own `input` where the command runs in that text's shell; undefined where any of it is unknown.
 */
function segmentInput(segment: ShellSegment, structure: ShellStructure, input: readonly string[] | undefined, scan: TextScan): readonly string[] | undefined {
  if (segment.redirects.some((target) => target.kind !== 'string' && /^0?<(?!<)/.test(target.operator))) return undefined;
  const texts = segment.heredocs.filter((doc) => /^0?<</.test(doc.operator)).map(heredocText);
  for (const target of segment.redirects) {
    if (target.kind !== 'string' || !/^0?<<</.test(target.operator)) continue;
    const written = target.word ?? (target.template !== undefined ? templateText(target.template) : undefined);
    if (written === undefined) return undefined;
    texts.push(`${written}\n`);
  }
  const feeder = feederOf(structure, segment);
  if (feeder !== undefined) {
    const fed = pipedText(feeder, scan);
    if (fed === undefined || fed === UNKNOWN_PRINT) return undefined;
    texts.push(...fed);
  }
  if (texts.length > 0) return texts;
  // a compound command's `<` or a pipe into one feeds the commands inside it
  return segment.sequential && !structure.redirects.some((target) => /^0?<(?!<)/.test(target.operator)) ? input : undefined;
}

/**
 * The command whose output a pipe feeds `segment`'s standard input with: the one before it, and for a command in a compound
 * command a pipe feeds (`a | { sh; }`, `a | while read l; do sh; done`), the one before that compound command.
 */
function feederOf(structure: ShellStructure, segment: ShellSegment): ShellSegment | undefined {
  const list = segmentsHolding(structure, segment);
  let at = list?.indexOf(segment) ?? -1;
  if (at <= 0) return undefined;
  if (segment.pipesIn) return list![at - 1];
  for (; at > 0 && !list![at]!.sequential && !list![at]!.pipesIn; at--) {
    if (list![at - 1]!.pipesOut) return list![at - 1];
  }
  return undefined;
}

/** The segments of the structure, or of the substitution in it, that holds `segment`. */
function segmentsHolding(structure: ShellStructure, segment: ShellSegment): readonly ShellSegment[] | undefined {
  if (structure.segments.includes(segment)) return structure.segments;
  for (const each of structure.segments) {
    for (const inner of each.substitutions) {
      const found = segmentsHolding(inner, segment);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

// How many texts the code xargs makes of its input may be (`inputCode`); past it the input is read as unknown.
const MAX_INPUT_TEXTS = 64;
// A piece of an input line as xargs reads it: a single- or double-quoted string, a backslash's character, blanks, plain text.
const XARGS_PIECE = /'([^']*)'|"([^"]*)"|\\([\s\S])|([ \t]+)|([^'"\\ \t]+)/g;

/**
 * The code xargs makes of its input (`InputCode`), read as what runs it reads it: each item of a known input put in its code,
 * or the input as code. An unknown input is a computed part of the code holding it, and leaves code that is the input whole
 * undecided.
 */
function inputCode(codes: readonly InputCode[], input: readonly string[] | undefined, scan: TextScan, names: boolean, depth: number): void {
  for (const code of codes) {
    const known = code.fromFile ? undefined : input;
    const items = known === undefined ? undefined : code.parallel === undefined ? xargsItems(known, code.delimiter) : delimitedItems(known, code.delimiter ?? null, true);
    const { replace, template } = code;
    let texts: string[];
    if (code.parallel !== undefined) {
      const commands = parallelCommands(code.parallel, items !== undefined && items.length <= MAX_INPUT_TEXTS ? items : undefined);
      if (commands === undefined) {
        scan.cannotTell();
        return;
      }
      texts = commands;
    } else if (items !== undefined && items.length <= MAX_INPUT_TEXTS) {
      texts = template === undefined || replace === undefined ? items : items.map((item) => template.replaceAll(replace, item));
    } else if (template !== undefined && replace !== undefined && template.trim() !== replace) {
      texts = [template.replaceAll(replace, code.dialect === 'cmd' ? COMPUTED_TEXT : '$()')];
    } else {
      scan.cannotTell();
      return;
    }
    scan.withHomes(scan.homesOf(code.user), () => {
      if (code.unknownFolder) scan.word('$()', { cd: true });
      for (const text of texts) {
        if (code.code) scan.code(text);
        // xargs gives its command an empty standard input
        else nestedText({ text, user: code.user, unknownFolder: code.unknownFolder, ...(code.dialect ? { dialect: code.dialect } : {}), ...(code.encoded ? { encoded: true } : {}) }, scan, false, names, depth + 1, []);
      }
    });
  }
}

/** A word holding xargs' or find's replace string with each item of a known input put in it, or a computed part for an unknown one. */
function replacedTexts(written: string, { replace, fromFile, delimiter }: ReplaceInput, input: readonly string[] | undefined): string[] {
  const items = fromFile || input === undefined ? undefined : xargsItems(input, delimiter);
  return items === undefined || items.length > MAX_INPUT_TEXTS ? [written.replaceAll(replace, '$()')] : items.map((item) => written.replaceAll(replace, item));
}

// The escapes GNU xargs and GNU parallel read in a delimiter, beside octal and `\x` hexadecimal ones as printf reads them.
const DELIMITER_ESCAPES: Readonly<Record<string, string>> = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\' };

/** A `-d` delimiter as xargs (one character) or parallel (`several`) reads it; undefined where computed or not one it takes. */
function decodedDelimiter(written: string | null, several: boolean): string | undefined {
  if (written === null) return undefined;
  let decoded = '';
  for (let k = 0; k < written.length; k++) {
    if (written[k] !== '\\') {
      decoded += written[k];
      continue;
    }
    const escape = /^\\(?:0?([0-7]{1,3})|x([0-9a-fA-F]{1,2})|([abfnrtv\\]))/.exec(written.slice(k));
    if (escape === null) return undefined;
    decoded += escape[3] !== undefined ? DELIMITER_ESCAPES[escape[3]]! : String.fromCharCode(parseInt(escape[1] ?? escape[2]!, escape[1] !== undefined ? 8 : 16));
    k += escape[0].length - 1;
  }
  return decoded !== '' && (several || [...decoded].length === 1) ? decoded : undefined;
}

/** The items of input texts split at a delimiter (`decodedDelimiter`), quotes and backslashes plain; undefined where it cannot be read. */
function delimitedItems(texts: readonly string[], written: string | null, several: boolean): string[] | undefined {
  const delimiter = decodedDelimiter(written, several);
  if (delimiter === undefined) return undefined;
  const items = new Set(texts.flatMap((text) => text.split(delimiter)));
  items.delete('');
  return [...items];
}

/**
 * The items GNU xargs may make of input texts: split at its `-d` or `-0` delimiter where given (`delimitedItems`), else for
 * any other option each text whole, each line with the blanks before it dropped (`-I`, `-L`), that line with its quotes and
 * backslashes read, and each blank-separated word so read.
 */
function xargsItems(texts: readonly string[], delimiter: string | null | undefined): string[] | undefined {
  if (delimiter !== undefined) return delimitedItems(texts, delimiter, false);
  const items = new Set<string>();
  for (const text of texts) {
    if (text.trim() !== '') items.add(text.replace(/\n$/, ''));
    for (const line of text.split('\n')) {
      const trimmed = line.replace(/^[ \t]+/, '');
      if (trimmed === '') continue;
      items.add(trimmed);
      let word: string | undefined;
      let read = '';
      for (const piece of trimmed.matchAll(XARGS_PIECE)) {
        if (piece[4] !== undefined) {
          if (word !== undefined) items.add(word);
          word = undefined;
          read += piece[4];
          continue;
        }
        const part = piece[1] ?? piece[2] ?? piece[3] ?? piece[5] ?? '';
        word = (word ?? '') + part;
        read += part;
      }
      if (word !== undefined) items.add(word);
      items.add(read);
    }
  }
  items.delete('');
  return [...items];
}

// A use of a variable in any shell's text: bash's `$NAME` and `${NAME...}`, PowerShell's `$env:NAME`, cmd's `%NAME%` and `!NAME!`.
const VARIABLE_USE = /\$\{?(?:env:)?([A-Za-z_]\w*)|[%!]([A-Za-z_][\w()]*)[%!]/gi;
const DECLARING = /^(?:export|declare|typeset|readonly)$/;

/**
 * A builtin that sets the variables its words name (`read X`, `printf -v X`): its option letters that take a value, attached or
 * as the next word, those whose value names a variable and those whose value is bash code it runs, and whether its operands name
 * variables.
 */
interface NamingBuiltin {
  readonly values: string;
  readonly names: string;
  readonly code: string;
  readonly operands: boolean;
}

const READS_LINES: NamingBuiltin = { values: 'CcdnOsu', names: '', code: 'C', operands: true };
const NAMES_OPERANDS: NamingBuiltin = { values: '', names: '', code: '', operands: true };

// The builtins that may set a variable: by the words they name (bash 5.2's options), by code the scan does not read (`runs`: a
// sourced file, `trap` text, an alias), or by the command they run (`runs a command`: eval and the wrappers of builtins).
const SETTING_BUILTINS: ReadonlyMap<string, NamingBuiltin | 'runs' | 'runs a command'> = new Map<string, NamingBuiltin | 'runs' | 'runs a command'>([
  ['read', { values: 'adinNptu', names: 'a', code: '', operands: true }],
  ['mapfile', READS_LINES],
  ['readarray', READS_LINES],
  ['printf', { values: 'v', names: 'v', code: '', operands: false }],
  ['wait', { values: 'p', names: 'p', code: '', operands: false }],
  ['getopts', NAMES_OPERANDS],
  ['unset', NAMES_OPERANDS],
  ['let', NAMES_OPERANDS],
  ['select', NAMES_OPERANDS],
  ...['source', '.', 'trap', 'alias'].map((name): [string, 'runs'] => [name, 'runs']),
  ...['eval', 'command', 'builtin', 'exec'].map((name): [string, 'runs a command'] => [name, 'runs a command']),
]);

/**
 * What the builtin `words` run after their wrappers (`command`, `builtin`) sets: the variables it names and the bash code it runs
 * (`mapfile -C`); `runs` for one that may set any variable, undefined for no such builtin or one whose options it cannot read.
 * `mayBeOption`: whether the computed word at an index where an option may stand may be one; a builtin whose operands name
 * no variable (`printf`, `wait`) sets none through a computed operand.
 */
function builtinSets(words: ReadonlyArray<string | undefined>, mayBeOption: (k: number) => boolean = () => true): { readonly names: readonly string[]; readonly code: readonly string[] } | 'runs' | undefined {
  const at = wrapping(words, 'bash').names.at(-1)!;
  const name = words[at];
  if (name === undefined) return 'runs';
  const builtin = SETTING_BUILTINS.get(name);
  if (builtin === 'runs') return 'runs';
  if (builtin === undefined || builtin === 'runs a command') return undefined;
  if (builtin.operands && words.includes(undefined)) return 'runs';
  const names: string[] = [];
  const code: string[] = [];
  let k = at + 1;
  for (; k < words.length && (words[k] === undefined || /^-./.test(words[k]!)); k++) {
    if (words[k] === undefined) {
      if (mayBeOption(k)) return 'runs';
      break;
    }
    const word = words[k]!;
    if (word === '--') {
      k++;
      break;
    }
    const letter = [...word.slice(1)].findIndex((each) => builtin.values.includes(each));
    if (letter < 0) continue;
    const value = letter + 2 < word.length ? word.slice(letter + 2) : words[++k];
    if (value === undefined) return 'runs';
    if (builtin.names.includes(word[letter + 1]!)) names.push(value);
    if (builtin.code.includes(word[letter + 1]!)) code.push(value);
  }
  if (builtin.operands) names.push(...(words.slice(k) as string[]));
  return { names, code };
}
// A startup file a shell the text starts reads first.
const STARTUP_FILE = /\b(?:BASH_ENV|ENV)\b/;
// Where bash evaluates arithmetic, in which `X=1` and `X++` assign, each group one: `(( ))` and `$(( ))`, `$[ ]`, a `[[ ]]`
// (`arithmeticTexts` reads its tests), `let`'s words, an expansion's subscript, and the offset and length of a slice of a
// variable or the positional parameters (`${X:1:2}`, `${@:1}`).
const ARITHMETIC = /\(\(([\s\S]*?)\)\)|\$\[([\s\S]*?)\]|\[\[([\s\S]*?)\]\]|\blet\b([^;&|\n]*)|\$\{[#!]?(?:[A-Za-z_]\w*|\d+|[@*])(?:\[([^}]*)\])?(?::(?![-=+?])([^}]*))?/dg;
// A `[[ ]]` operand: quoted strings, escapes and other text up to a blank.
const TEST_WORD = String.raw`(?:"(?:[^"\\]|\\[\s\S])*"|'[^']*'|\\[\s\S]|[^\s"'\\])+`;
// The operands a `[[ ]]` evaluates as arithmetic: both sides of `-eq` and its family, and the name `-v` tests.
const TESTED = new RegExp(String.raw`(${TEST_WORD})\s+-(?:eq|ne|lt|le|gt|ge)\s+(${TEST_WORD})|(?<!\S)-v\s+(${TEST_WORD})`, 'g');
// A name arithmetic may assign: one no `$` expands.
const ARITHMETIC_NAME = /(?<![$\w{])[A-Za-z_]\w*/g;
// `${X=...}` and `${X:=...}`, an array element's included, assign X where it is unset (or empty); after `!`, the variable X names.
const DEFAULT_ASSIGNMENT = new RegExp(String.raw`\$\{(!?)([A-Za-z_]\w*)(?:${SUBSCRIPT})?:?=`, 'g');

/** The texts bash evaluates as arithmetic (`ARITHMETIC`), found in `located` and read from `read` at the same offsets. */
function arithmeticTexts(located: string, read: string): string[] {
  return [...located.matchAll(ARITHMETIC)].flatMap((match) => match.indices!.slice(1).flatMap((span, group): string[] => {
    if (span === undefined) return [];
    const text = read.slice(span[0], span[1]);
    if (group !== 2) return [text];
    const tested = [...text.matchAll(TESTED)].flatMap(([, left, right, name]) => (name !== undefined ? [testedSubscript(name)] : [left!, right!]));
    return [...arithmeticTexts(located.slice(span[0], span[1]), text), ...tested];
  }));
}

/** The arithmetic `-v` evaluates in the name it tests: its subscript, or the whole word where an expansion may give one. */
function testedSubscript(word: string): string {
  return /[$`]/.test(word) ? word : /\[([\s\S]*)\]/.exec(word)?.[1] ?? '';
}
// A bare word naming a variable a builtin sets: `X`, `X=value`, `X[1]`.
const NAMED_WORD = /^([A-Za-z_]\w*)(?:\[[^\]]*\])?(?:\+?=|$)/;

/**
 * A declaration builtin's options: `plain` where `NAME=value` assigns the value as written (only `-x`, `-g`, `-a`, `-r`),
 * `computes` where an option changes the value or what the name reads (`-n`, `-l`, `-u`, `-c`, `-i`, `-I`) or is computed.
 */
function declarationOptions(words: ReadonlyArray<string | undefined>): { readonly plain: boolean; readonly computes: boolean } {
  let plain = true;
  let computes = false;
  for (const word of words.slice(1)) {
    if (word === undefined) return { plain: false, computes: true };
    if (word === '--' || !/^[-+]/.test(word)) break;
    if (/[nlucIi]/.test(word.slice(1))) computes = true;
    if (!/^[-+][xgar]+$/.test(word)) plain = false;
  }
  return { plain, computes };
}

/**
 * Marks each variable bash text uses where no assignment of its own certainly ran first (`TextScan.inherits`): a plain
 * assignment, or one `export`, `declare`, `typeset` or `readonly` makes with only the options `declarationOptions` calls
 * plain, that runs exactly once in the text's own shell (`ShellSegment.unconditional`) and ends before the use, or a `for`
 * header, which assigns its variable before each pass of its body (`bodyUses`). A prefix assignment (`X=1 cmd`) sets only
 * its command's environment. A variable something may set that the scan does not read as an
 * assignment (`TextScan.computes`): a name a builtin sets, arithmetic, `${X:=...}`, a declaration option that changes the value,
 * and every variable where the text runs code the scan does not read, a computed command, or a builtin given a computed word.
 */
function markInheritedUses(command: string, structure: ShellStructure, scan: TextScan): void {
  const assignedBy = new Map<string, number>();
  const record = (name: string, end: number): void => {
    if (!assignedBy.has(name)) assignedBy.set(name, end);
  };
  const computed = new Set<string>();
  let anyName = structure.unparsable || STARTUP_FILE.test(command);
  const segments: ShellSegment[] = [];
  const collect = (parsed: ShellStructure): void => {
    for (const segment of parsed.segments) {
      segments.push(segment);
      segment.substitutions.forEach(collect);
    }
  };
  collect(structure);
  // the values the text assigns each variable, undefined where one is no literal
  const literals = new Map<string, string[] | undefined>();
  for (const { assignments } of segments) {
    for (const { name, value } of assignments) {
      const known = literals.has(name) ? literals.get(name) : [];
      literals.set(name, known === undefined || value === undefined ? undefined : [...known, value]);
    }
  }
  // a computed command name runs what its value names: unless it is one variable whose literal and inherited values name no
  // builtin that sets a variable, any (an empty value leaves the next word the command)
  const mayAssign = (template: readonly ShellPart[] | undefined): boolean => {
    const only = template?.length === 1 ? template[0] : undefined;
    if (typeof only !== 'object' || !('variable' in only)) return true;
    const values = literals.has(only.variable) ? literals.get(only.variable) : [];
    return values === undefined || [...values, scan.inheritedValue(only.variable) ?? ''].some((value) => {
      const first = value.trim().split(/\s+/)[0] ?? '';
      return SETTING_BUILTINS.has(first) || DECLARATION_BUILTINS.has(first);
    });
  };
  // the computed words that stand where a builtin's option may, judged once every variable something else may set is known
  const optionWords: Array<readonly ShellPart[] | undefined> = [];
  for (const { words, templates } of segments) {
    if (words.length === 0) continue;
    if (words[0] === undefined) {
      if (mayAssign(templates[0])) anyName = true;
      continue;
    }
    const sets = builtinSets(words, (k) => {
      optionWords.push(templates[k]);
      return false;
    });
    // a callback is code that runs in the text's own shell
    if (sets === 'runs' || (sets !== undefined && sets.code.length > 0)) {
      anyName = true;
      continue;
    }
    const declares = DECLARATION_BUILTINS.has(words[0]) && declarationOptions(words).computes;
    if (declares && words.includes(undefined)) {
      anyName = true;
      continue;
    }
    for (const word of declares ? words.slice(1) : sets?.names ?? []) {
      const named = NAMED_WORD.exec(word!);
      if (named !== null) computed.add(named[1]!);
    }
  }
  for (const body of arithmeticTexts(command, command)) for (const [name] of body.matchAll(ARITHMETIC_NAME)) computed.add(name);
  for (const [, indirect, name] of command.matchAll(DEFAULT_ASSIGNMENT)) {
    if (indirect === '!') anyName = true;
    else computed.add(name!);
  }
  // a word whose text may start with `-` may be an option that names any variable (`printf "$X"` with `X=-vY`)
  const mayLeadWithDash = (template: readonly ShellPart[] | undefined): boolean => {
    if (template === undefined) return true;
    for (const part of template) {
      if (typeof part === 'string') {
        if (part !== '') return part.startsWith('-');
        continue;
      }
      if ('tilde' in part) return false;
      if ('substitution' in part || computed.has(part.variable)) return true;
      const values = literals.has(part.variable) ? literals.get(part.variable) : [];
      if (values === undefined) return true;
      // an unquoted value's leading blanks split off
      const read = [...values, scan.inheritedValue(part.variable) ?? ''].map((value) => (part.quoted ? value : value.trimStart()));
      if (read.some((value) => value.startsWith('-'))) return true;
      if (read.every((value) => value !== '')) return false;
    }
    return false;
  };
  if (optionWords.some(mayLeadWithDash)) anyName = true;
  for (const segment of structure.unparsable ? [] : structure.segments) {
    if (!segment.unconditional) continue;
    if (segment.words.length === 0) {
      for (const assignment of segment.assignments) {
        if (assignment.raw !== undefined) record(assignment.name, assignment.offset + assignment.name.length + (assignment.append ? 2 : 1) + assignment.raw.length);
      }
    } else if (DECLARING.test(segment.words[0] ?? '') && declarationOptions(segment.words).plain) {
      segment.words.forEach((word, k) => {
        const declared = k === 0 || word === undefined ? null : /^([A-Za-z_]\w*)\+?=/.exec(word);
        if (declared !== null) record(declared[1]!, segment.offsets[k]! + segment.rawWords[k]!.length);
      });
    }
  }
  const inBody = bodyUses(structure);
  for (const use of command.matchAll(VARIABLE_USE)) {
    const name = use[1] ?? use[2]!;
    // a shell a wrapper started may lack or hold any value the text's own shell inherited, but those bash reads its own way,
    // HOME among them only where a user switch, not a dropped variable, decides it
    if (anyName || (scan.inheritedUnknown && !BASH_UNREAD.test(name)) || (name === 'HOME' && scan.homeUnknown)) scan.computes(name);
    const end = assignedBy.get(name);
    if ((end === undefined || use.index < end) && !inBody(name, use.index)) scan.inherits(name);
  }
  for (const name of computed) scan.computes(name);
  // the runtime reads these itself, so a text that may set any variable may set them, read or not
  if (anyName) for (const name of CONVERSION_SETTINGS) scan.computes(name);
}

/**
 * Whether a use of `name` at offset `at` of the parsed text lies in a segment of the body of a `for` loop over `name`, whose
 * header assigned it before that pass; its list and a redirection after `done`, which bash opens before the loop runs, lie
 * outside the body. Only top-level segments' offsets are the text's own, so a loop inside `$( )` holds no use.
 */
function bodyUses(structure: ShellStructure): (name: string, at: number) => boolean {
  const bodies = (structure.unparsable ? [] : structure.loops).flatMap(({ variable, start, end }) =>
    variable === undefined ? [] : [{ variable, spans: structure.segments.slice(start, end).flatMap(segmentSpans) }],
  );
  return (name, at) => bodies.some(({ variable, spans }) => variable === name && spans.some(([from, to]) => from <= at && at < to));
}

/** The command lines cmd may get from its words, as the shell that starts it builds one (`ShellText.args`). */
function cmdLines(inner: ShellText, caller: ScanDialect): readonly string[] {
  const args = inner.args;
  if (args === undefined) return [`/c ${inner.text}`];
  if (caller === 'bash') return msysCommandLine(args, 'cmd') ?? [];
  if (caller === 'powershell') return psCommandLines(args, 'cmd') ?? [];
  return args.every((arg) => arg !== undefined) ? [args.join(' ')] : [];
}

/** One word of a command's reading; `splits`: a value that may split into words the scan cannot read. */
interface ReadWord {
  readonly word: string | undefined;
  readonly written: string | undefined;
  readonly splits?: true;
}

/**
 * The words a command's shell text is read from, one reading per choice of its computed words' values (docs/permissions.md
 * "Control files"), an unquoted value split at blanks. A value that may split into words the scan cannot read, where the
 * command's name or an option may stand (`optionPosition`: `bash $O`, `env $O`, `$O`), leaves the call undecided.
 */
function commandReadings(segment: ShellSegment, words: ReadonlyArray<string | undefined>, scan: TextScan, folder: string | undefined): CommandReading[] {
  const written = segment.words.map((word, k) => word ?? (segment.templates[k] === undefined ? patternText(segment.patterns[k]) : undefined));
  // past the readings' bound each computed word may be any text, which a shell running it makes undecided
  const unbounded = (): CommandReading[] => {
    if (segment.templates.some((template, k) => template !== undefined && splitsValue(template) && optionPosition(words, k))) scan.undecided = true;
    return [{ words: [...words], written: written.map((word) => word ?? UNREAD_TEXT), origin: words.map((_, k) => k) }];
  };
  // a list per word of the segment, so a value split into several keeps the other words' places
  let readings: ReadWord[][][] = [segment.words.map((_, k) => [{ word: words[k], written: written[k] }])];
  const blanks = scan.assigns('IFS');
  for (const [k, template] of segment.templates.entries()) {
    if (segment.words[k] !== undefined || template === undefined) continue;
    const values = scan.readings(templateText(template), { text: true });
    if (values === undefined) return unbounded();
    const splits = splitsValue(template);
    const read = (value: string): ReadWord[] => {
      if (!splits) return [{ word: value.includes(UNREAD_TEXT) ? undefined : value, written: value }];
      if (folder !== undefined && CURRENT_FOLDER.test(value)) return [{ word: folder, written: value }];
      // a variable the environment leaves unset is empty
      const set = value.replace(/\$\{([A-Za-z_]\w*)\}/g, (whole, name: string) => (SHELL_SET_VARIABLE.test(name) || BASH_UNREAD.test(name) || scan.inheritedValue(name) !== undefined ? whole : ''));
      // a positional parameter's code is read where a text runs its arguments (`runsArguments`)
      if (blanks || set.includes(UNREAD_TEXT) || /[*?[`]|\$\(|\$\{?[A-Za-z_]/.test(set)) return [{ word: undefined, written: value, splits: true }];
      return set.split(/[ \t\n]+/).filter((part) => part !== '').map((part) => ({ word: part, written: part }));
    };
    readings = readings.flatMap((reading) => values.map((value) => reading.map((cells, j) => (j === k ? read(value) : cells))));
    if (readings.length > MAX_TEXT_READINGS) return unbounded();
  }
  return readings.map((reading) => {
    const cells = reading.flat();
    const origin = reading.flatMap((cellsOf, k) => cellsOf.map(() => k));
    const readWords = cells.map((cell) => cell.word);
    const splitAt = cells.findIndex((cell, i) => cell.splits === true && optionPosition(readWords, i));
    if (splitAt >= 0) {
      // find reads a word that splits into several as its options or expression, which quoting keeps one word
      const program = segment.words[wrapping(words, 'bash').names.at(-1)!];
      const raw = segment.rawWords[origin[splitAt]!]!;
      scan.cannotTell(program === 'find' ? l('{0} Quote the computed word if it names one path: {1}.', UNREADABLE_TEXT, `"${raw}"`) : undefined);
    }
    return { words: readWords, written: cells.map((cell) => cell.written), origin };
  });
}

/** One reading of a command's words (`commandReadings`); `origin`: the index in the segment of the word each came from. */
interface CommandReading {
  readonly words: Array<string | undefined>;
  readonly written: Array<string | undefined>;
  readonly origin: readonly number[];
}

// A computed word that is the folder the shell is in: `$(pwd)`, `$(pwd -P)`, `$PWD`.
const CURRENT_FOLDER = /^(?:\$\(\s*pwd(?:\s+-[LP])?\s*\)|\$\{PWD\})$/;

/**
 * Whether a computed word holds an unquoted `$NAME` or `$(...)`, whose value bash splits and expands as a pattern; an empty
 * `$()` stands for a positional parameter, whose code `runsArguments` reads.
 */
function splitsValue(template: readonly ShellPart[]): boolean {
  return template.some((part) => typeof part === 'object' && ('variable' in part || ('substitution' in part && part.body.trim() !== '')) && !part.quoted);
}

/** Whether a redirection writes the file its target names: any `>` but one that copies or closes a descriptor (`>&2`, `>&-`). */
function writesFile(redirect: ShellRedirect): boolean {
  return redirect.operator.includes('>') && !(redirect.operator.endsWith('&') && /^(?:\d+|-)$/.test(redirect.word ?? ''));
}

// cmd's own commands whose words name no file they open: they print, set or move through text.
const CMD_DATA_COMMANDS: ReadonlySet<string> = new Set(['echo', 'set', 'rem', 'title', 'color', 'ver', 'vol', 'cls', 'exit', 'break', 'verify', 'prompt', 'path', 'date', 'time', 'shift', 'goto', 'endlocal', 'setlocal', 'popd', 'pause', 'assoc', 'ftype']);
// The switches before cmd's `/k`, which runs its text as `/c` does and then reads its input.
const CMD_KEEP = /^((?:[\s"]*\/(?:[dsqau]|[evf]:(?:on|off)|t:[0-9a-f]{1,2})(?=[\s"/]|$))*[\s"]*\/)k/i;

/** cmd's command line (the words after its name, `/c` included) into `scan`, read as cmd reads it (docs/cmd-parsing.md "How cmd reads it"). */
function cmdText(line: string, scan: TextScan, names: boolean, depth: number): void {
  if (depth > MAX_NESTED_SHELLS) {
    scan.undecided = true;
    return;
  }
  const start = cmdSwitches(line.replace(CMD_KEEP, '$1c'));
  if ('help' in start) return;
  if ('blocked' in start) {
    // with no `/c`, `/k` or `/r`, cmd runs only its input
    if (/\/[ckr]/i.test(line)) cmdFallback(line, scan, names, depth);
    return;
  }
  const parsed = parseCmdLine(start, (name) => scan.cmdVariable(name));
  if ('blocked' in parsed) {
    cmdFallback(start.command, scan, names, depth);
    return;
  }
  scan.withDialect('cmd', () => {
    for (const segments of parsed.readings) for (const segment of segments) cmdSegment(segment, scan, names, depth);
  });
}

/** One command of a cmd line: its redirections' files, and its words by the ways cmd may take its name. */
function cmdSegment(segment: CmdSegment, scan: TextScan, names: boolean, depth: number): void {
  for (const target of segment.redirects) cmdWord(target, scan, { ancestors: true });
  // each side of a pipe runs in a child cmd, which reads its text again
  if (segment.piped) {
    cmdText(`/d /s /c "${segment.text}"`, scan, names, depth + 1);
    return;
  }
  for (const command of segment.commands) cmdCommand(command, segment, scan, names, depth);
}

/** A word of a cmd command, its quotes dropped as cmd's own commands drop them; a pattern also as Windows matches it. */
function cmdWord(text: string, scan: TextScan, options: WordOptions): void {
  const word = text.replaceAll('"', '').replaceAll(COMPUTED_TEXT, '$()');
  if (word === '') return;
  scan.word(word, options);
  if (!options.cd && WINDOWS_WILDCARD.test(word)) scan.word(word, { ...options, glob: true, windows: true });
}

/** A cmd switch (`/y`, `/s`); a `/` word with more separators is a path Git Bash rewrote (`/c/Users/x`). */
function cmdSwitch(token: string): boolean {
  return /^\/[^/\\]*$/.test(token);
}

/** One way cmd takes a command: an internal command by what it does with its words, or a program with its arguments. */
function cmdCommand({ name, internal, rest }: CmdCommand, segment: CmdSegment, scan: TextScan, names: boolean, depth: number): void {
  const tokens = cmdTokens(rest).map(({ text }) => text);
  if (name === undefined) {
    for (const token of tokens) cmdWord(token, scan, { ancestors: true });
    return;
  }
  if (!internal) {
    cmdProgram(name, rest, segment, scan, names, depth);
    return;
  }
  // a `%NAME%` cmd reads after its `set` ran (`call`, a later line of its input) may hold the value it set
  if (name === 'set') for (const set of cmdSetNames(rest)) scan.cmdSets(set);
  if (CMD_DATA_COMMANDS.has(name)) return;
  if (name === 'cd' || name === 'chdir' || name === 'pushd') {
    // with extensions the whole text without quotes, without them its first word; a pattern leads into the first folder it matches
    const text = rest.replace(/^[\s,;=]*\/d(?=[\s,;=]|$)/i, '');
    const first = cmdTokens(text)[0]?.text;
    for (const target of new Set([text.replaceAll('"', '').trim(), first?.replaceAll('"', '')])) if (target) cmdWord(target, scan, { cd: true });
    return;
  }
  if (name === 'for') return cmdFor(rest, segment, scan, names, depth);
  if (name === 'if') return cmdIf(rest, segment, scan, names, depth);
  if (name === 'call') return cmdText(`/d /c ${rest}`, scan, names, depth + 1);
  if (name === 'start') return cmdStart(rest, segment, scan, names, depth);
  // type refuses a folder, dir prints names, and the others open or change what they name, a folder's files included
  const follows = name === 'dir' && dirRecurses(tokens, scan);
  const options: WordOptions = name === 'type' ? { shallow: true } : name === 'dir' && !segment.piped ? { shallow: true, lists: true, follows } : { ancestors: true, follows };
  const operands = tokens.filter((token) => !cmdSwitch(token));
  if (name === 'dir' && operands.length === 0) operands.push('.');
  for (const operand of operands) for (const part of new Set(name === 'copy' ? [operand, ...operand.split('+')] : [operand])) cmdWord(part, scan, options);
  // copy writes into its destination, `.` without one, by each source's name, and a folder source's files by theirs (measured)
  if (name === 'copy' && operands.length > 0) {
    const folder = operands.length === 1 ? '.' : operands.at(-1)!.replaceAll('"', '');
    const sources = (operands.length === 1 ? operands : operands.slice(0, -1)).flatMap((operand) => operand.replaceAll('"', '').split('+'));
    const spelled = sources.map((source) => (WINDOWS_WILDCARD.test(source) || source.includes(COMPUTED_TEXT) ? undefined : source));
    if (folder.includes(COMPUTED_TEXT) || WINDOWS_WILDCARD.test(folder)) unspelledDestination(scan, [folder.replaceAll(COMPUTED_TEXT, '$()')], 'names', spelled);
    else {
      writesByName(scan, folder, spelled);
      // a folder source copies its files by their names, which any link directly in the destination may be
      if (spelled.every((source) => source !== undefined)) scan.wordUnlessFiles(folder, spelled as string[], INTO_ENTRIES);
      else scan.word(folder, INTO_ENTRIES);
    }
  }
  // ren's new name lies in its source's folder
  if ((name === 'ren' || name === 'rename') && operands.length >= 2) cmdWord(path.win32.join(path.win32.dirname(operands[0]!.replaceAll('"', '')), operands[1]!.replaceAll('"', '')), scan, options);
}

/** The variables cmd's `set` text sets: `NAME=value`, `"NAME=value"`, `/p NAME=`, and every name a `/a` expression holds. */
function cmdSetNames(rest: string): string[] {
  const arithmetic = /^[\s,;=]*\/a(?=[\s,;="]|$)([\s\S]*)$/i.exec(rest);
  if (arithmetic !== null) return [...arithmetic[1]!.matchAll(/[A-Za-z_][\w.$#@]*/g)].map(([name]) => name);
  const assigned = /^[\s,;=]*(?:\/p[\s,;=]*)?"?([^="]+)=/i.exec(rest);
  return assigned === null ? [] : [assigned[1]!.trim()];
}

/** Whether `dir` walks below its folders: with `/s`, which enters junctions, or a DIRCMD the check does not read. */
function dirRecurses(tokens: readonly string[], scan: TextScan): boolean {
  return tokens.some((token) => cmdSwitch(token) && token.split('/').some((part) => part.toLowerCase() === 's')) || scan.cmdVariable('DIRCMD') !== 'unset';
}

/** A program cmd starts, its arguments as its runtime splits them, each a path, a pattern too where the program may expand it. */
function cmdProgram(name: string, rest: string, segment: CmdSegment, scan: TextScan, names: boolean, depth: number): void {
  const base = name.split(/[\\/]/).at(-1)!.toLowerCase().replace(/\.(?:exe|com)$/, '');
  if (base === 'cmd') return cmdText(rest, scan, names, depth + 1);
  scan.word(name, { bareIsName: true });
  const expands = mayExpandWildcards(name, 'cmd');
  // the same split with each computed part as text, for the folder a copy writes into
  const written = nativeArgumentReadings(rest.replaceAll(COMPUTED_TEXT, '$()'), base);
  for (const [reading, args] of nativeArgumentReadings(rest, base).entries()) {
    const words = [name, ...args];
    // cmd finds Windows' bsdtar or Git's GNU tar, whichever PATH lists first
    const follows = commandFollows(base === 'tar' ? ['bsdtar', ...args] : words, 'bash');
    const destination = destinationOf(words, 'bash');
    const inners = innerCommands(words, words, 'cmd');
    for (const inner of inners.texts) scan.withHomes(scan.homesOf(inner.user), () => nestedText(inner, scan, false, names, depth + 1));
    inputCode(inners.input ?? [], undefined, scan, names, depth);
    const searchString = expands ? searchStringAt(words, 0) : undefined;
    words.forEach((arg, k) => {
      if (k === 0 || arg === undefined) return;
      const options: WordOptions = { ancestors: true, follows, ...destinationWord(destination, k) };
      scan.word(arg, options);
      if (expands && k !== searchString && !cmdSwitch(arg) && WINDOWS_WILDCARD.test(arg)) scan.word(arg, { ...options, glob: true, windows: true });
    });
    destinationWrites(scan, destination, words.length, (k) => words[k], (k) => {
      const text = written[reading]?.[k - 1];
      return text === undefined || written[reading]!.length !== args.length ? undefined : [text];
    });
    const root = implicitRoot(words, 'bash', { stdin: segment.piped });
    if (root !== undefined) scan.word(root, { ancestors: true, follows });
  }
}

/** `for`: its root and set (files, folders, a file's lines or a command's output), then its command for each item. */
function cmdFor(rest: string, segment: CmdSegment, scan: TextScan, names: boolean, depth: number): void {
  const parsed = /^([\s\S]*?)%{1,2}(?:~[a-z$:]*)?[^\s%]\s+in\s*\(([\s\S]*?)\)\s*do(?=[\s,;=(@"]|$)([\s\S]*)$/i.exec(rest);
  if (parsed === null) return cmdFallback(rest, scan, names, depth);
  const [, head = '', set = '', body = ''] = parsed;
  const options = cmdTokens(head).map(({ text }) => text);
  const flag = (letter: string): number => options.findIndex((option) => option.toLowerCase() === `/${letter}`);
  const recursive = flag('r');
  if (recursive >= 0) {
    // `for /r` walks every folder below its root, junctions included
    const root = options[recursive + 1];
    cmdWord(root !== undefined && !root.startsWith('/') ? root : '.', scan, { ancestors: true, follows: true });
  }
  const bodyCommands = cmdBlock(body);
  if (flag('f') >= 0) {
    // a quoted or backquoted item is a command whose output for reads, any other a file whose lines it reads
    for (const item of cmdTokens(set).map(({ text }) => text)) {
      const command = /^(['`])([\s\S]*)\1$/.exec(item);
      if (command !== null) cmdText(`/d /c ${command[2]}`, scan, names, depth + 1);
      else cmdWord(item, scan, { shallow: true });
    }
  } else if (flag('l') < 0) {
    // the items are names a pattern gives; a command that only prints them reads none, and only /d gives folders
    const printsOnly = segment.redirects.length === 0 && bodyCommands.every((command) => command.internal && CMD_DATA_COMMANDS.has(command.name ?? ''));
    const itemOptions: WordOptions = printsOnly ? { shallow: true, lists: true } : flag('d') >= 0 ? { ancestors: true } : { shallow: true };
    for (const item of cmdTokens(set).map(({ text }) => text)) cmdWord(item, scan, itemOptions);
  }
  for (const command of bodyCommands) cmdCommand(command, segment, scan, names, depth);
}

/** `if`: its condition's operands are text (an `exist` file is only tested), then the command it runs, either branch of an `else`. */
function cmdIf(rest: string, segment: CmdSegment, scan: TextScan, names: boolean, depth: number): void {
  const condition = rest.replace(/^[\s,;=]*(?:\/i[\s,;=]+)?(?:not[\s,;=]+)?/i, '');
  const parsed = /^(?:(?:exist|errorlevel|cmdextversion|defined)[\s,;=]+(?:"[^"]*"|[^\s,;=]+)|(?:"[^"]*"|[^\s=]+)\s*==\s*(?:"[^"]*"|[^\s=]+)|(?:"[^"]*"|\S+)\s+(?:equ|neq|lss|leq|gtr|geq)\s+(?:"[^"]*"|\S+))[\s,;=]+([\s\S]*)$/i.exec(condition);
  if (parsed === null) return cmdFallback(rest, scan, names, depth);
  for (const command of cmdBlock(parsed[1]!)) cmdCommand(command, segment, scan, names, depth);
}

/** The commands of a block `if` or `for` runs, `(a) else (b)` giving both, each in the ways cmd may take its name. */
function cmdBlock(text: string): CmdCommand[] {
  return text.split(/\)\s*else\s*/i).flatMap((part) => {
    const command = part.trim().replace(/^[(\s,;=@]+/, '').replace(/\)+$/, '').trim();
    return command === '' ? [] : cmdCommands(command);
  });
}

/** `start`: its title and options, a folder it starts the command in, then the command. */
function cmdStart(rest: string, segment: CmdSegment, scan: TextScan, names: boolean, depth: number): void {
  const tokens = cmdTokens(rest);
  let k = 0;
  for (let titled = false; k < tokens.length; k++) {
    const token = tokens[k]!.text;
    if (token.startsWith('"') && !titled) titled = true;
    else if (/^\/d$/i.test(token)) cmdWord(tokens[++k]?.text ?? '', scan, { cd: true });
    else if (/^\/d./i.test(token)) cmdWord(token.slice(2), scan, { cd: true });
    else if (!token.startsWith('/')) break;
  }
  if (k < tokens.length) for (const command of cmdCommands(rest.slice(tokens[k]!.offset))) cmdCommand(command, segment, scan, names, depth);
}

/**
 * A cmd text its reading refuses, word by word: each word a path and a pattern, and the shell text each command starts.
 * `%NAME%` gives what `cmdVariable` gives, and a part of a variable or a `!NAME!` is computed. A text starting with a quote
 * is read as written and without its first and last quote, as `/c` may take it.
 */
function cmdFallback(text: string, scan: TextScan, names: boolean, depth: number): void {
  const expanded = text.trimStart().replace(/%([^%\s]+)%|![^!\s]+!/g, (whole, name?: string) => {
    const value = name === undefined || name.includes(':') ? 'computed' : scan.cmdVariable(name);
    return typeof value === 'object' ? value.value : value === 'unset' ? whole : COMPUTED_TEXT;
  });
  const last = expanded.lastIndexOf('"');
  const stripped = expanded.startsWith('"') && last > 0 ? expanded.slice(1, last) + expanded.slice(last + 1) : expanded;
  scan.withDialect('cmd', () => {
    for (const words of new Set([expanded, stripped].flatMap(cmdWords))) {
      const inners = innerCommands(words, words, 'cmd');
      for (const inner of inners.texts) nestedText(inner, scan, false, names, depth + 1);
      inputCode(inners.input ?? [], undefined, scan, names, depth);
      const follows = commandFollows(words, 'bash');
      for (const word of words) cmdWord(word, scan, { ancestors: true, follows });
    }
  });
}

/** A cmd text's commands split at `&`, `|`, parentheses and line breaks outside double quotes, words at blanks, `^` escaping the next character, quotes dropped. */
function cmdWords(text: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word: string | undefined;
  let quoted = false;
  const endWord = (): void => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endCommand = (): void => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  for (let k = 0; k < text.length; k++) {
    const c = text[k]!;
    if (c === '"') {
      quoted = !quoted;
      word ??= '';
    } else if (!quoted && c === '^' && k + 1 < text.length) {
      word = (word ?? '') + text[++k];
    } else if (!quoted && /[&|()\r\n]/.test(c)) {
      endCommand();
    } else if (!quoted && /\s/.test(c)) {
      endWord();
    } else {
      word = (word ?? '') + c;
    }
  }
  endCommand();
  return commands;
}

/** A bash pattern word as its program gets it where it matches no file: each word its braces give, joined by a blank. */
function patternText(pattern: string | undefined): string | undefined {
  const words = pattern === undefined ? undefined : braceExpansion(pattern, MAX_BRACE_WORDS);
  return words?.filter((word) => word !== '').map(patternLiteral).join(' ');
}

// What `printedText` gives for a printer whose output the scan cannot read.
const UNKNOWN_PRINT = 'unknown';

/** The printer a command's words run after their wrappers, by its file name (`command printf`, `/bin/echo`), and its name's index. */
function printerOf(words: ReadonlyArray<string | undefined>): { readonly name: 'echo' | 'printf'; readonly at: number } | undefined {
  const at = wrapping(words, 'bash').names.at(-1)!;
  const file = words[at]?.split(process.platform === 'win32' ? /[\\/]/ : '/').at(-1);
  const name = process.platform === 'win32' ? file?.toLowerCase().replace(/\.exe$/, '') : file;
  return name === 'echo' || name === 'printf' ? { name, at } : undefined;
}

/** What an `echo` or `printf` command pipes to the next one (`printerOutput`); undefined where it pipes nothing. */
function pipedText(segment: ShellSegment | undefined, scan: TextScan): string[] | typeof UNKNOWN_PRINT | undefined {
  return segment === undefined || !segment.pipesOut ? undefined : printerOutput(segment, scan, 'pipe');
}

/**
 * What an `echo` or `printf` command prints, read as paths wherever it goes (`printerOutput`); `readBack`: a command of the text
 * may read it back, so a computed format that places arguments makes it UNKNOWN_PRINT.
 */
function printedPaths(segment: ShellSegment, scan: TextScan, readBack: boolean): string[] | typeof UNKNOWN_PRINT | undefined {
  return printerOutput(segment, scan, readBack ? 'read back' : 'stored');
}

/**
 * What an `echo` or `printf` command prints, as bash's builtins print it (`echoed`, `printfText`), once for each value its
 * computed words may hold, an unquoted one split at blanks; undefined for any other command. Into a pipe, UNKNOWN_PRINT where
 * the output cannot be read: a pattern, a value no text gives, a variable the scan cannot read. Read as paths, an unread part
 * is a computed one (`$()`), and UNKNOWN_PRINT is only where a computed format places arguments and the text reads it back.
 */
function printerOutput(segment: ShellSegment, scan: TextScan, use: 'pipe' | 'read back' | 'stored'): string[] | typeof UNKNOWN_PRINT | undefined {
  const paths = use !== 'pipe';
  const words = roleWords(segment);
  const printer = printerOf(words);
  if (printer === undefined) return undefined;
  // the values a computed word may hold; read back as paths, one that is an option (`printf -v`) prints less, never another path
  const named = [...words.slice(0, printer.at), printer.name, ...words.slice(printer.at + 1)].map((word, k) => {
    const template = segment.templates[k];
    const values = word !== undefined || template === undefined ? undefined : scan.readings(templateText(template), { text: false })?.map((text) => scan.literal(text));
    return word ?? (values?.length === 1 && values[0] !== undefined ? values[0] : paths ? '' : undefined);
  });
  const roles = argumentRoles(named, 'bash');
  if (roles === undefined) return paths ? undefined : UNKNOWN_PRINT;
  if (roles.roles.some((role, k) => k > printer.at && role !== 'data')) return undefined;
  const format = printer.at + 1 + (printer.name === 'printf' && segment.words[printer.at + 1] === '--' ? 1 : 0);
  let readings: string[][] = [[]];
  for (let k = printer.at + 1; k < segment.words.length; k++) {
    const word = segment.words[k];
    const template = segment.templates[k];
    let values: string[][];
    if (word !== undefined) {
      values = [[word]];
    } else {
      const texts = template === undefined ? undefined : scan.readings(templateText(template), { text: false });
      const read = texts?.map((text) => (text.includes(UNREAD_TEXT) ? undefined : scan.literal(text)));
      const literals = read?.every((text) => text !== undefined) ? read : undefined;
      if (literals === undefined && (!paths || (use === 'read back' && printer.name === 'printf' && k === format && k + 1 < segment.words.length))) return UNKNOWN_PRINT;
      const splits = template !== undefined && splitsValue(template);
      if (splits && literals?.some((text) => /[*?[]/.test(text)) === true && !paths) return UNKNOWN_PRINT;
      const given = literals ?? texts?.map((text) => text.replaceAll(UNREAD_TEXT, '$()').replace(/\$\{[^}]*\}/g, '$()')) ?? ['$()'];
      values = given.map((text) => (splits ? text.split(/[ \t\n]+/).filter((part) => part !== '') : [text]));
    }
    readings = readings.flatMap((before) => values.map((value) => [...before, ...value]));
    if (readings.length > MAX_TEXT_READINGS) return UNKNOWN_PRINT;
  }
  const texts = new Set<string>();
  for (const args of readings) {
    const printed = printer.name === 'echo' ? echoed(args, paths) : printfText(args, paths);
    if (printed === undefined) return UNKNOWN_PRINT;
    for (const text of printed) texts.add(text);
  }
  return [...texts];
}

// bash's one-character backslash escapes in printf's format, its `%b` argument and `echo -e`'s text.
const PRINT_ESCAPES: Readonly<Record<string, string>> = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\' };
// The octal escapes each reads: `\NNN` in a format, `\0NNN` in echo's text, either in `%b`'s.
const PRINT_OCTAL = { format: /^([0-7]{1,3})/, echo: /^0([0-7]{0,3})/, argument: /^(?:0([0-7]{0,3})|([1-7][0-7]{0,2}))/ } as const;

/**
 * Text with bash's backslash escapes read as printf's format (`format`), its `%b` (`argument`) or `echo -e` (`echo`) read them,
 * observed with bash 5.2: an escape none reads stays as written, `\'`, `\"` and `\?` are read only in a format, and `\c` ends
 * all output outside one (`stop`). Undefined for a character past ASCII, whose bytes the locale decides; `lenient`: that
 * character is a computed part (`$()`).
 */
function printEscapes(text: string, kind: keyof typeof PRINT_OCTAL, lenient = false): { readonly text: string; readonly stop: boolean } | undefined {
  let out = '';
  for (let k = 0; k < text.length; k++) {
    const next = text[k + 1];
    if (text[k] !== '\\' || next === undefined) {
      out += text[k];
      continue;
    }
    const rest = text.slice(k + 1);
    const octal = PRINT_OCTAL[kind].exec(rest);
    const hex = /^x([0-9a-fA-F]{1,2})|^u([0-9a-fA-F]{1,4})|^U([0-9a-fA-F]{1,8})/.exec(rest);
    if (octal !== null || hex !== null) {
      const code = octal !== null ? parseInt(octal[1] ?? octal[2] ?? '0', 8) || 0 : parseInt(hex![1] ?? hex![2] ?? hex![3]!, 16);
      if (code > 0x7f && !lenient) return undefined;
      out += code > 0x7f ? '$()' : String.fromCharCode(code);
      k += (octal ?? hex)![0].length;
    } else if (PRINT_ESCAPES[next] !== undefined) {
      out += PRINT_ESCAPES[next];
      k++;
    } else if (kind === 'format' && `'"?`.includes(next)) {
      out += next;
      k++;
    } else if (kind !== 'format' && next === 'c') {
      return { text: out, stop: true };
    } else {
      out += '\\';
    }
  }
  return { text: out, stop: false };
}

/**
 * What bash's `echo` prints of its words: its leading `-n`, `-e` and `-E` words are options, the last of `-e` and `-E` deciding
 * whether it reads escapes; with neither, both ways, since `shopt -s xpg_echo` makes it read them. `lenient` as `printEscapes`.
 */
function echoed(args: readonly string[], lenient = false): string[] | undefined {
  let at = 0;
  let escapes: boolean | undefined;
  let newline = true;
  for (; at < args.length && /^-[neE]+$/.test(args[at]!); at++) {
    for (const option of args[at]!.slice(1)) {
      if (option === 'n') newline = false;
      else escapes = option === 'e';
    }
  }
  const text = args.slice(at).join(' ');
  const plain = newline ? `${text}\n` : text;
  if (escapes === false || (escapes === undefined && !text.includes('\\'))) return [plain];
  const read = printEscapes(text, 'echo', lenient);
  if (read === undefined) return undefined;
  const decoded = `${read.text}${newline && !read.stop ? '\n' : ''}`;
  return escapes === true ? [decoded] : [plain, decoded];
}

// A piece of printf's format: `%%`, a conversion with its flags, width and precision, or other text.
const PRINTF_PIECE = /%%|%([-+ #0]*)(\*|\d+)?(?:\.(\*|\d*))?([diouxXcsbq])?|[^%]+/g;

/**
 * What bash's `printf` prints (observed with bash 5.2): its format, escapes read, each conversion given the next argument or
 * an empty or zero one past them, the whole format again while arguments remain. Undefined for a conversion other than
 * `%s`, `%b`, `%q`, `%c` and the integer ones, or an integer it cannot read; `lenient`: such a conversion is a computed part.
 */
function printfText(args: readonly string[], lenient = false): string[] | undefined {
  const at = args[0] === '--' ? 1 : 0;
  const format = args[at];
  if (format === undefined) return [''];
  const values = args.slice(at + 1);
  let next = 0;
  let out = '';
  const take = (): string | undefined => values[next++];
  for (;;) {
    let converts = false;
    for (const piece of format.matchAll(PRINTF_PIECE)) {
      const [whole, flags = '', width, precision, conversion] = piece;
      if (whole === '%%') {
        out += '%';
        continue;
      }
      if (!whole.startsWith('%')) {
        const read = printEscapes(whole, 'format', lenient);
        if (read === undefined) return undefined;
        out += read.text;
        continue;
      }
      converts = true;
      const size = width === '*' ? Number(take() ?? '0') : Number(width ?? '0');
      const limit = precision === undefined ? undefined : precision === '*' ? Number(take() ?? '0') : Number(precision || '0');
      const number = conversion !== undefined && /[diouxX]/.test(conversion) ? printfInteger(take() ?? '0') : undefined;
      const unread = conversion === undefined || !Number.isInteger(size) || (limit !== undefined && !Number.isInteger(limit)) || (/[diouxX]/.test(conversion) && (number === undefined || (number < 0n && !/[di]/.test(conversion))));
      if (unread && !lenient) return undefined;
      if (unread) {
        if (conversion === undefined) take();
        out += '$()';
        continue;
      }
      let text: string;
      if (number !== undefined) {
        text = number.toString(conversion === 'o' ? 8 : conversion === 'x' || conversion === 'X' ? 16 : 10);
        if (conversion === 'X') text = text.toUpperCase();
        if (flags.includes('+') && number >= 0n) text = `+${text}`;
        if (flags.includes('0') && !flags.includes('-')) {
          const sign = /^[-+]/.test(text) ? text[0]! : '';
          text = sign + text.slice(sign.length).padStart(size - sign.length, '0');
        }
      } else {
        const value = take() ?? '';
        if (conversion === 'b') {
          const read = printEscapes(value, 'argument', lenient);
          if (read === undefined) return undefined;
          text = read.text;
          if (read.stop) return [out + text];
        } else {
          text = conversion === 'c' ? value.slice(0, 1) : conversion === 'q' ? `'${value.replaceAll("'", "'\\''")}'` : value;
        }
        if (limit !== undefined) text = text.slice(0, limit);
      }
      out += flags.includes('-') || size < 0 ? text.padEnd(Math.abs(size)) : text.padStart(size);
    }
    if (!converts || next >= values.length) break;
  }
  return [out];
}

/** An integer argument as bash's printf reads it: `'c` the character's code, `0x` hexadecimal, a leading `0` octal; undefined for any other. */
function printfInteger(value: string): bigint | undefined {
  const text = value.trim();
  if (text === '') return 0n;
  if (/^['"]/.test(text)) {
    const code = text.codePointAt(1) ?? 0;
    return code <= 0x7f ? BigInt(code) : undefined;
  }
  const parsed = /^([-+]?)(?:0[xX]([0-9a-fA-F]+)|0([0-7]*)|([1-9]\d*))$/.exec(text);
  if (parsed === null) return undefined;
  const [, sign, hex, octal, decimal] = parsed;
  const magnitude = hex !== undefined ? BigInt(`0x${hex}`) : octal !== undefined ? BigInt(`0o${octal || '0'}`) : BigInt(decimal!);
  return sign === '-' ? -magnitude : magnitude;
}

/** Whether the command `words` run, after their wrappers, follows the links below a folder it walks. */
function commandFollows(words: ReadonlyArray<string | undefined>, dialect: ShellKind, wrapped: Wrapping = wrapping(words, dialect)): boolean {
  return followsLinks(words.slice(wrapped.names.at(-1)), dialect);
}

/** Whether the listing `words` run, after their wrappers, lists below the folders it names. */
function commandListsBelow(words: ReadonlyArray<string | undefined>, dialect: ShellKind, wrapped: Wrapping): boolean {
  return listsBelow(words.slice(wrapped.names.at(-1)), dialect);
}

/** The folder the copy or move `words` run, after their wrappers, writes into, its indices in `words`. */
function commandDestination(words: ReadonlyArray<string | undefined>, dialect: ShellKind, wrapped: Wrapping): Destination | undefined {
  const program = wrapped.names.at(-1)!;
  const found = destinationOf(words.slice(program), dialect);
  if (found === undefined) return undefined;
  return { at: typeof found.at === 'number' ? program + found.at : found.at, writes: found.writes, sources: found.sources.map((k) => program + k) };
}

// A copy's or move's destination written by name only: neither its links nor another word opened there are followed.
const INTO: WordOptions = { follows: false, destination: true };
// A destination written at every depth, through the links there.
const INTO_TREE: WordOptions = { follows: true, destination: true };
// A destination written by names the check cannot spell out, through a link directly in it.
const INTO_ENTRIES: WordOptions = { shallow: true, flat: true, follows: true, destination: true };

/** What a copy's or move's word `k` adds to its options. */
function destinationWord(destination: Destination | undefined, k: number): WordOptions {
  if (destination === undefined) return {};
  if (destination.at === undefined) return destination.writes === 'tree' ? { follows: true } : {};
  return k !== destination.at ? {} : destination.writes === 'tree' ? INTO_TREE : INTO;
}

/** A source word's last name, which a copy writes in its destination folder; undefined where the word names none. */
function lastName(word: string | undefined, separators: RegExp): string | undefined {
  const name = word?.replace(new RegExp(`${separators.source}+$`), '').split(separators).at(-1);
  return name === undefined || name === '' || name === '.' || name === '..' ? undefined : name;
}

/** A copy writes each source's name in `folder`, through a link of that name; a source the check cannot spell out, through any link directly in it. */
function writesByName(scan: TextScan, folder: string, sources: ReadonlyArray<string | undefined>): void {
  // bash on Linux and macOS takes a backslash as part of a name
  const separators = scan.shell === 'bash' && process.platform !== 'win32' ? /\// : /[\\/]/;
  const names = sources.map((source) => lastName(source, separators));
  if (names.some((name) => name === undefined)) {
    scan.word(folder, INTO_ENTRIES);
    return;
  }
  // a link of that name to a folder takes the file into that folder
  for (const name of names) scan.word(/[\\/]$/.test(folder) ? `${folder}${name}` : `${folder}/${name}`, { ancestors: true });
}

// What ends the text of a destination word the check spells out: a wildcard of bash, PowerShell or Windows, or PowerShell's escape.
const UNSPELLED = /[*?[\]`<>]/;

/** The folder a destination word lies in: its longest literal folder, `.` for a word that starts with a name, undefined for one a computed part may make any path. */
function literalFolder(scan: TextScan, text: string): string | undefined {
  // bash on Linux and macOS takes a backslash as part of a name
  const separators = scan.shell === 'bash' && process.platform !== 'win32' ? '/' : '/\\';
  for (let k = text.length - 1; k >= 0; k--) {
    if (!separators.includes(text[k]!)) continue;
    const head = text.slice(0, k + 1);
    const folder = UNSPELLED.test(head) ? undefined : scan.literal(head);
    if (folder !== undefined) return folder;
  }
  return /^[^$`%~@(\\/]/.test(text) ? '.' : undefined;
}

/**
 * A copy into a word the check cannot spell out, `texts` each text it may be: a text it spells out as that folder, any other
 * through every link at every depth below the literal folder it lies in, which holds each folder it may name; the control files
 * there are the word's own (`TextScan.unknownPart`, `globbed`).
 */
function unspelledDestination(scan: TextScan, texts: readonly string[] | undefined, writes: 'tree' | 'names', sources: ReadonlyArray<string | undefined>): void {
  if (texts === undefined) {
    scan.undecided = true;
    return;
  }
  for (const text of texts) {
    const folder = UNSPELLED.test(text) ? undefined : scan.literal(text);
    if (folder !== undefined && writes === 'names') writesByName(scan, folder, sources);
    else if (folder !== undefined) scan.word(folder, { ancestors: true, ...INTO_TREE });
    else {
      const below = literalFolder(scan, text);
      if (below !== undefined) scan.word(below, INTO_TREE);
    }
  }
}

/**
 * The files a copy writes in its destination beyond its words (docs/link-index.md "The check"); `literal`: word `k` as the command
 * gets it, undefined where the check cannot spell it out; `unspelled`: then each text it may be, undefined past the readings' bound.
 */
function destinationWrites(scan: TextScan, destination: Destination | undefined, count: number, literal: (k: number) => string | undefined, unspelled: (k: number) => readonly string[] | undefined): void {
  if (destination === undefined || destination.writes === 'renames') return;
  const { at, writes } = destination;
  if (at === 'cwd') {
    if (writes === 'tree') scan.word('.', { ancestors: true, ...INTO_TREE });
    else writesByName(scan, '.', destination.sources.map(literal));
    return;
  }
  const sources = at === undefined ? [undefined] : destination.sources.map(literal);
  for (const k of at === undefined ? Array.from({ length: Math.max(count - 1, 0) }, (_, n) => n + 1) : [at]) {
    const word = literal(k);
    if (word === undefined) unspelledDestination(scan, unspelled(k), writes, sources);
    else if (writes === 'names' && at === undefined && !/^[-\u2013\u2014\u2015]/.test(word)) scan.word(word, INTO_ENTRIES);
    else if (writes === 'names' && at !== undefined) writesByName(scan, word, sources);
  }
}

/** A word as its program gets it, a substitution in it as `$()`, whose own segments are judged where they run. */
function decodedWord(segment: ShellSegment, k: number): string {
  return decodedText(segment.words[k], segment.templates[k], segment.patterns[k]);
}

/** A parsed word's text (`decodedWord`): its literal value, else its parts, else its pattern's text. */
function decodedText(word: string | undefined, template: readonly ShellPart[] | undefined, pattern: string | undefined): string {
  if (word !== undefined) return word;
  if (template !== undefined) return templateText(template.map((part) => (typeof part === 'object' && 'substitution' in part ? { ...part, body: '' } : part)));
  return patternLiteral(patternOf(pattern));
}

/** A segment's words for `argumentRoles`: a computed word as its text where literal text or `~` starts it, so it is no option. */
function roleWords(segment: ShellSegment): Array<string | undefined> {
  return segment.words.map((word, k) => {
    const template = segment.templates[k];
    const head = template?.[0];
    if (word !== undefined) return word;
    if (head === undefined) return patternOption(segment.patterns[k])?.text;
    return (typeof head === 'string' ? !head.startsWith('-') : 'tilde' in head) ? templateText(template!) : undefined;
  });
}

/**
 * A pattern word whose literal text spells `--option=` before any live character or computed part, which every word it
 * expands to starts with: `text` as `argumentRoles` reads it, `value` the pattern after the `=`.
 */
function patternOption(pattern: string | undefined): { readonly text: string; readonly value: string } | undefined {
  if (pattern === undefined) return undefined;
  let literal = '';
  for (const match of pattern.matchAll(PATTERN_PIECE)) {
    const char = match[1] ?? match[2];
    if (char === undefined || (match[2] !== undefined && '*?[{'.includes(char))) return undefined;
    literal += char;
    if (char !== '=') continue;
    return /^--[A-Za-z0-9][\w-]*=$/.test(literal) ? { text: patternLiteral(pattern), value: pattern.slice(match.index + 1) } : undefined;
  }
  return undefined;
}

// rg's `-h` or `-V` in a cluster of short flags, before any letter that takes the rest of the word as its value (`RG_ROLES`).
const RG_SPECIAL_SHORT = /^-[^-ABCEMTdefgjmrt]*[hV]/;

/** A command's words with the arguments its program's configuration adds after its name (`configuredWords`). */
interface Configured {
  readonly words: ReadonlyArray<string | undefined>;
  /** The index of the program's name; the words' length when nothing is added. */
  readonly at: number;
  /** The added words; one undefined word for a configuration the check cannot read, whose arguments may be any. */
  readonly added: ReadonlyArray<string | undefined>;
  /** The configuration file the program opens where no word of the command names it. */
  readonly file?: string;
  /** The added words decide whether the program walks the folder it runs in. */
  readonly root: boolean;
}

/**
 * rg with its RIPGREP_CONFIG_PATH file's arguments first, as ripgrep's flags/config.rs and parse.rs read them; grep with
 * GREP_OPTIONS's, which grep 3.5 and older split at blanks, and GNU tar with TAR_OPTIONS's, read the same way.
 */
function configuredWords(words: ReadonlyArray<string | undefined>, wrapped: Wrapping, scan: TextScan): Configured {
  const at = wrapped.names.at(-1)!;
  const name = words[at];
  const none: Configured = { words, at: words.length, added: [], root: false };
  if (name !== 'rg' && name !== 'grep' && name !== 'tar') return none;
  const own = words.slice(at + 1);
  const flags = own.includes('--') ? own.slice(0, own.indexOf('--')) : own;
  if (name === 'rg' && flags.some((word) => word === '--no-config' || word === '--help' || word === '--version' || RG_SPECIAL_SHORT.test(word ?? ''))) return none;
  const variable = name === 'rg' ? 'RIPGREP_CONFIG_PATH' : name === 'grep' ? 'GREP_OPTIONS' : 'TAR_OPTIONS';
  const prefix = `${variable}=`;
  const wrapperValue = words.slice(0, at).filter((word) => word?.startsWith(prefix) === true).at(-1)?.slice(prefix.length);
  const setting = wrapperValue === undefined ? scan.settingOf(variable) : { value: wrapperValue, environment: false };
  if (setting === undefined || setting.value === '') return none;
  const configured = (added: ReadonlyArray<string | undefined>, file?: string): Configured => ({
    words: [...words.slice(0, at + 1), ...added, ...words.slice(at + 1)],
    at,
    added,
    ...(file === undefined ? {} : { file }),
    root: name === 'rg',
  });
  if (setting.value === undefined) return configured([undefined]);
  if (name !== 'rg') {
    const split = scan.literal(setting.value)?.trim().split(/(?<!\\)\s+/).filter((word) => word !== '').map((word) => word.replace(/\\(\s)/g, '$1'));
    return configured(split ?? [undefined]);
  }
  const file = scan.literal(setting.value);
  const text = file === undefined ? undefined : scan.configText(file);
  const lines = text?.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'));
  return configured(lines ?? [undefined], setting.environment ? setting.value : undefined);
}

/**
 * The values a command's prefix assignments and its wrappers' `NAME=value` words give msys2-runtime's conversion settings in the
 * environment of a program the command starts, each a value one of its programs may hand the next; null where one is computed,
 * appended, or may be dropped or replaced by a word the check cannot read (`env -i`, `-u`, `-S`).
 */
function conversionSettings(segment: ShellSegment, words: ReadonlyArray<string | undefined>, program: number): Map<string, Array<string | null>> {
  const settings = new Map<string, Array<string | null>>();
  const set = (name: string, value: string | null): void => {
    settings.set(name, [...(settings.get(name) ?? []), value]);
  };
  for (const assignment of segment.assignments) {
    if (CONVERSION_SETTINGS.includes(assignment.name)) set(assignment.name, assignment.append ? null : assignment.value ?? null);
  }
  for (let k = 1; k < program; k++) {
    const word = words[k];
    const named = word === undefined ? null : /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(word);
    if (named !== null) {
      if (CONVERSION_SETTINGS.includes(named[1]!)) set(named[1]!, named[2]!);
    } else if (word === undefined || /^-(?:[^-]*[iuS]|-(?:ignore-environment|unset|split-string))/.test(word)) {
      for (const name of CONVERSION_SETTINGS) set(name, null);
    }
  }
  return settings;
}

/** `text` with each span replaced by a space, so no piece joins across one. */
function unread(text: string, spans: ReadonlyArray<readonly [number, number]>): string {
  const parts: string[] = [];
  let at = 0;
  for (const [start, end] of [...spans].sort(([a], [b]) => a - b)) {
    if (end <= at) continue;
    const from = Math.max(start, at);
    parts.push(text.slice(at, from), ' '.repeat(end - from));
    at = end;
  }
  parts.push(text.slice(at));
  return parts.join('');
}

/** A word the parser gives as a pattern; one it gave none for is wholly computed. */
function patternOf(pattern: string | undefined): string {
  return pattern ?? '$()';
}

/** A word as written without its quotes, for a pattern the parser did not expand. */
function unquoted(raw: string): string {
  return raw.replace(/["']/g, '');
}

/** A computed word as text: `~` stays `~`, a variable becomes `${NAME}`, a substitution `$(...)`. */
function templateText(parts: readonly ShellPart[]): string {
  return parts.map((part) => {
    if (typeof part === 'string') return part;
    if ('tilde' in part) return '~';
    if ('variable' in part) return `\${${part.variable}}`;
    return `$(${part.body})`;
  }).join('');
}

/** A pattern word's text: its escapes removed, its `${NAME}` and `$()` parts kept for `expand` and UNEXPANDED. */
function patternLiteral(pattern: string): string {
  return pattern.replace(PATTERN_PIECE, (whole, escaped?: string, plain?: string) => escaped ?? plain ?? whole);
}

/** The index of a pattern word's first live character of `chars`, or its length when none is. */
function liveAt(pattern: string, chars: string): number {
  for (const match of pattern.matchAll(PATTERN_PIECE)) if (match[2] !== undefined && chars.includes(match[2])) return match.index;
  return pattern.length;
}

/** The index of a pattern word's last live character of `chars`, or -1 when none is. */
function lastLiveAt(pattern: string, chars: string): number {
  let last = -1;
  for (const match of pattern.matchAll(PATTERN_PIECE)) if (match[2] !== undefined && chars.includes(match[2])) last = match.index;
  return last;
}

/** A pattern word as `globMatches` reads a pattern: each escaped character after ESCAPED, an escaped `/` and on win32 a quoted backslash a separator. */
function globText(pattern: string): string {
  return pattern.replace(PATTERN_PIECE, (whole, escaped?: string, plain?: string) => {
    if (escaped === undefined) return plain === ESCAPED ? '' : plain ?? whole;
    if (escaped === '/' || (escaped === '\\' && process.platform === 'win32')) return '/';
    return escaped === ESCAPED ? '' : `${ESCAPED}${escaped}`;
  });
}

/**
 * A pattern word with each `$$` (`PROCESS_ID`) a live `[0-9]*`, since the shell's process ID is digits within one name; with
 * `written`, every other live `*`, `?` and `[` escaped, as bash hands the word over where its own pattern matches nothing.
 */
function processIdPattern(pattern: string, written: boolean): string {
  return pattern.replace(PATTERN_PIECE, (whole, _escaped?: string, plain?: string) => {
    if (whole === PROCESS_ID) return '[0-9]*';
    return written && plain !== undefined && '*?['.includes(plain) ? `\\${plain}` : whole;
  });
}

/** `globText`'s text as written, its ESCAPED marks dropped. */
function unmarked(text: string): string {
  return text.replaceAll(ESCAPED, '');
}

/** The index of the last separator in `globText`'s text: a `/`, or a `\` that is no escaped character. */
function lastSeparator(text: string): number {
  for (let k = text.length - 1; k >= 0; k--) if (text[k] === '/' || (text[k] === '\\' && text[k - 1] !== ESCAPED)) return k;
  return -1;
}

/** `globText`'s text as a bash pattern (`bash-glob.ts`): each mark a backslash escape, each other backslash a separator. */
function bashPattern(text: string): string {
  let pattern = '';
  for (let k = 0; k < text.length; k++) {
    const c = text[k]!;
    if (c === ESCAPED && k + 1 < text.length) pattern += `\\${text[++k]}`;
    else pattern += c === '\\' ? '/' : c;
  }
  return pattern;
}

/** A pattern word read one way: the literal folder before its first pattern part, and a matcher for each part after it. */
interface GlobReading {
  readonly literal: string;
  readonly parts: readonly string[];
  readonly matchers: ReadonlyArray<(segment: string) => boolean>;
}

/**
 * A PowerShell word as the FileSystem provider reads a `-Path` (docs/powershell-wildcards.md): each `.` and each `..` with the
 * part before it dropped first, then each part from the first holding `*`, `?`, `[` or a backtick matched as a wildcard.
 * Undefined when no part is one, or for a network path, which is never collapsed.
 */
function psReading(text: string): GlobReading | undefined {
  const kept = collapsedParts(text);
  const first = kept?.findIndex((part) => /[*?[`]/.test(part)) ?? -1;
  if (kept === undefined || first < 0) return undefined;
  const parts = kept.slice(first);
  const wildcardPath = psHasWildcard(kept.join('/'));
  return { literal: first === 0 ? '.' : `${kept.slice(0, first).join('/')}/`, parts, matchers: parts.map((part, k) => psPathSegment(part, { wildcardPath, last: k === parts.length - 1 })) };
}

/**
 * A word as Windows looks it up (docs/cmd-parsing.md "Windows wildcards"): `.` and `..` collapsed first, then each part from
 * the first holding `*`, `?`, `<`, `>` or `"` matched by long or short name. Undefined as for `psReading`.
 */
function windowsReading(text: string): GlobReading | undefined {
  const kept = collapsedParts(text);
  const first = kept?.findIndex((part) => WINDOWS_WILDCARD.test(part)) ?? -1;
  if (kept === undefined || first < 0) return undefined;
  const parts = kept.slice(first);
  return { literal: first === 0 ? '.' : `${kept.slice(0, first).join('/')}/`, parts, matchers: parts.map(windowsWildcard) };
}

/** A path's parts with each `.`, and each `..` with the part before it, dropped; undefined for a network path, which is never collapsed. */
function collapsedParts(text: string): string[] | undefined {
  if (/^[\\/]{2}/.test(text)) return undefined;
  const kept: string[] = [];
  for (const [k, part] of text.split(/[\\/]/).entries()) {
    const root = kept.length === 1 && (kept[0] === '' || /^[A-Za-z]:$/.test(kept[0]!));
    if (part === '..' && kept.length > 0 && kept.at(-1) !== '..' && !root) kept.pop();
    else if (part === '..' ? !root : k === 0 || (part !== '' && part !== '.')) kept.push(part);
  }
  return kept;
}

/** Whether pattern `parts` match an entry's `segments`: its first segments, or for a folder all of them as the pattern's first parts. */
function patternReaches(segments: readonly string[], parts: readonly ((segment: string) => boolean)[], extent: ControlEntry['extent']): boolean {
  if (segments.length < parts.length && extent !== 'folder') return false;
  return segments.slice(0, parts.length).every((segment, k) => parts[k]!(segment));
}

// A PowerShell parameter name: a dash of any of the kinds PowerShell reads as one.
const PS_PARAMETER = /^[-\u2013\u2014\u2015]/;
// A variable in a PowerShell token; `TextScan.literal` reads `$env:NAME`, `$HOME` and `$PWD` among them.
const PS_VARIABLE = /\$(?:\{|[\p{L}\p{Nd}_?^$:])/u;

// The PowerShell commands and drives that change which command a name runs.
// ... and what PowerShell keeps of tokens already run: `$$`, `$^` and `$MyInvocation`.
const PS_RENAMING = /\b(?:set-alias|new-alias|sal|nal|function|filter|invoke-expression|iex|import-module|ipmo)\b|\b(?:alias|function):|\benv:(?:path|pathext)\b|\$\{?[$^]|\$MyInvocation\b/i;

/**
 * Whether every PowerShell hands a native program `word` as the one argument it reads: Windows PowerShell 5.1 drops an empty
 * one, quotes none holding `"` or `'` as the program reads them, leaves a trailing `\` before its closing quote, and a comma
 * or `@` makes several (as the read-only classifier refuses them, `screenPsNativeArgs`).
 */
function nativeArgument(word: string, raw: string): boolean {
  return word !== '' && !/["'{},]/.test(word) && !word.startsWith('@') && !/,/.test(raw) && !(/\s/.test(word) && word.endsWith('\\'));
}

/** The indices of cmd's switches among a statement's words, up to the one that runs its text, which name no path (`/c` is no drive). */
function cmdSwitchIndices(words: ReadonlyArray<string | undefined>, at: number): Set<number> {
  const indices = new Set<number>();
  if (!/^cmd(?:\.exe)?$/i.test(words[at]?.split(/[\\/]/).at(-1) ?? '')) return indices;
  for (let k = at + 1; k < words.length && words[k]?.startsWith('/') === true; k++) {
    indices.add(k);
    if (/^\/[ckr]/i.test(words[k]!)) break;
  }
  return indices;
}

// The cmdlets that write their arguments to the pipeline; Write-Host writes to the host instead.
const PS_PRINTERS: ReadonlySet<string> = new Set(['write-output', 'echo', 'write']);

/**
 * What a PowerShell statement before a pipe writes to a native program's input, an object a line: a string expression
 * (`'a'`, `"a"`, `'a', 'b'`) or Write-Output's arguments, one text for each way pwsh 7 and 5.1 read the strings' escapes;
 * none for any other statement, or a string the scan cannot read.
 */
function psPrintedText(segment: PsSegment | undefined, scan: TextScan): string[] {
  if (segment === undefined || !segment.feeds) return [];
  const { words, raws } = psCommandTokens(segment, segment.words);
  const printer = words[0] !== undefined && !psExpression(words[0], raws[0]!) && PS_PRINTERS.has(words[0].toLowerCase());
  const readings: string[][] = [[], []];
  for (let k = printer ? 1 : 0; k < raws.length; k++) {
    const raw = raws[k]!;
    if (raw === ',' || (printer && PS_PARAMETER.test(raw))) continue;
    const single = /^['\u2018-\u201b]/.test(raw);
    if (!single && !/^["\u201c-\u201e]/.test(raw) && !(printer && words[k] !== undefined)) return [];
    const forms = psEscapeForms(raw);
    for (const [n, lines] of readings.entries()) {
      const form = forms[Math.min(n, forms.length - 1)]!;
      // a single-quoted string is as written; a double-quoted one expands its variables
      const line = single ? form : scan.literal(form);
      if (line === undefined) return [];
      lines.push(line);
    }
  }
  return [...new Set(readings.map((lines) => lines.join('\n')))].filter((text) => text !== '');
}

/** A PowerShell statement's command tokens and their roles; roles undefined for a statement the table does not know. */
function psRoles(segment: PsSegment): { tokens: ReturnType<typeof psCommandTokens>; roles: ReturnType<typeof argumentRoles> } {
  // a redirection's target is a file whatever the command is
  const tokens = psCommandTokens(segment, segment.words);
  return { tokens, roles: argumentRoles(tokens.words, 'powershell') };
}

// A use of a process variable in PowerShell text.
const PS_ENVIRONMENT_USE = /\$\{?env:([A-Za-z_]\w*)/gi;
// What may set a process variable that the scan does not read as an assignment: the Environment provider as a path, .NET's
// Environment class, and code it does not read (a call or dot-source operator, a script, Invoke-Expression, a module, a function).
const PS_SETS_ENVIRONMENT = /(?<![$\w{])env:|\[(?:system\.)?environment\]::|\[ref\]|\b(?:set-variable|new-variable|sv|nv|invoke-expression|iex|invoke-command|icm|import-module|ipmo|function|filter)\b|(?:^|[;|({\n])\s*[&.]\s*(?=\S)|\.ps[dm]?1\b/im;

/**
 * PowerShell text's `$env:NAME` assignments as values of NAME (`TextScan.assignValue`): a quoted string's text, any other
 * computed. Each `$env:` use where no assignment of a string certainly ran first (`PsSegment.topLevel`, ended before the
 * use) may read the inherited value, as `markInheritedUses` reads bash's, and every use any value where something the scan
 * does not read as an assignment may set one (PS_SETS_ENVIRONMENT, or text it cannot scan).
 */
function psEnvironment(command: string, segments: readonly PsSegment[], unscanned: boolean, scan: TextScan): void {
  const assignedBy = new Map<string, number>();
  const targets = new Set<number>();
  for (const segment of segments) {
    for (const assign of segment.assigns) {
      const name = /^\{?env:([A-Za-z_]\w*)\}?$/i.exec(assign.variable)?.[1];
      if (name === undefined) continue;
      targets.add(assign.offset);
      const key = scan.environmentKey(name);
      const literal = assign.plain && assign.operator === '=' && segment.words.length === 1 && /^['"]/.test(segment.raws[0] ?? '') ? segment.words[0] : undefined;
      scan.assignValue(key, literal === undefined ? undefined : { literal });
      scan.set(key, literal);
      if (literal === undefined) continue;
      scan.assign(key, literal);
      if (segment.topLevel && !assignedBy.has(key)) assignedBy.set(key, segment.offsets[0]! + segment.raws[0]!.length);
    }
  }
  const unread = unscanned || PS_SETS_ENVIRONMENT.test(command);
  for (const use of command.matchAll(PS_ENVIRONMENT_USE)) {
    const key = scan.environmentKey(use[1]!);
    if (unread) scan.computes(key);
    if (targets.has(use.index)) continue;
    const end = assignedBy.get(key);
    if (end === undefined || use.index < end) scan.inherits(key);
  }
}

/**
 * The PowerShell scan's tokens into `scan`, each by its command's role (`argumentRoles`), shell text a statement runs parsed in
 * turn, and as free text everything no role read. `mayExempt` and `names` as `bashText` takes them.
 */
function powershellText(command: string, scan: TextScan, mayExempt = true, names = true, depth = 0): void {
  if (depth > MAX_NESTED_SHELLS) {
    scan.undecided = true;
    return;
  }
  const segments: PsSegment[] = [];
  const end = scanPowershell(command, 0, 0, segments);
  psEnvironment(command, segments, end === undefined, scan);
  // as for bash (`rereads`): only where no statement the table does not know may read printed text back as a path
  const named = names && end !== undefined && !PS_RENAMING.test(command);
  const known = (segment: PsSegment): boolean => segment.words.length === 0 || CD_COMMANDS.has(segment.words[0]?.toLowerCase() ?? '') || psRoles(segment).roles !== undefined;
  const exempting = mayExempt && named && segments.every(known);
  // a listing's names reach no statement that may read them back as paths
  const listable = mayExempt && named && segments.every((segment) => known(segment) || LISTERS.has(segment.words[0]?.toLowerCase() ?? ''));
  const read: Array<readonly [number, number]> = [];
  for (const [i, segment] of segments.entries()) {
    const first = segment.words[0]?.toLowerCase();
    const cd = first !== undefined && CD_COMMANDS.has(first);
    const { tokens, roles } = psRoles(segment);
    const roleAt = new Map(tokens.offsets.map((offset, k) => [offset, roles?.roles[k]]));
    const tokenAt = new Map(tokens.offsets.map((offset, k) => [offset, k]));
    const wrapped = wrapping(tokens.words, 'powershell');
    const names = new Set(wrapped.names.map((k) => tokens.offsets[k]));
    // the call operators `&` and `.` run the command named after them
    const called = wrapped.names.at(-1)!;
    const program = tokens.words[called] === '&' || tokens.words[called] === '.' ? called + 1 : called;
    const switches = cmdSwitchIndices(tokens.words, program);
    // a native program may match a pattern itself, as FindFirstFile does
    const expanding = process.platform === 'win32' && roles?.cmdlet !== true && mayExpandWildcards(tokens.words[program] ?? '', 'powershell');
    const searchString = expanding ? searchStringAt(tokens.words, program) : undefined;
    for (const folder of wrapped.folders) scan.word(folder ?? '$()', { cd: true });
    for (const login of wrapped.logins) scan.withHomes([scan.loginHome(login)], () => scan.word('~', { cd: true }));
    const listing = listable && segment.topLevel && !segment.feeds && segment.assigns.length === 0 && LISTERS.has(first ?? '') && !segment.raws.some((raw) => /[$@]\(/.test(raw));
    // a PowerShell variable no assignment the scan reads gives (`$x = ...`) is text the scan cannot read where a shell runs it
    const written = tokens.words.map((word, k) => {
      const raw = tokens.raws[k]!;
      return word ?? (PS_VARIABLE.test(raw) && scan.literal(unquoted(raw)) === undefined ? UNREAD_TEXT : unquoted(raw));
    });
    const inner = innerCommands(tokens.words, written, 'powershell');
    // cmd walks nothing itself: `cmdText` judges each command of the line it runs as the walker it is
    const follows = !(cmdHost(tokens.words[program]) && inner.texts.some((text) => text.dialect === 'cmd' && text.undecided !== true)) && commandFollows(tokens.words, 'powershell', wrapped);
    const flat = follows && (listing ? !commandListsBelow(tokens.words, 'powershell', wrapped) : roles?.shallow === true);
    const below: WordOptions = listing ? { shallow: true, lists: true, follows, flat } : roles?.shallow ? { shallow: true, follows, flat } : { follows };
    const destination = commandDestination(tokens.words, 'powershell', wrapped);
    // one token 5.1 splits or merges moves every argument after it, so a native statement's tokens are data only all together
    const splitsNoArgument = tokens.words.every((word, k) => k === 0 || (word !== undefined && nativeArgument(word, tokens.raws[k]!)));
    // what this statement outputs reaches the host, never another command, a variable or a file
    const exempt = exempting && segment.topLevel && !segment.feeds && segment.assigns.length === 0 && !segment.raws.some((raw) => PS_REDIRECTION.test(raw));
    // pwsh 7's `cd` with no folder goes to the home
    if (cd && segment.raws.slice(1).every((raw) => PS_PARAMETER.test(raw))) scan.word('~', { cd: true });
    segment.raws.forEach((raw, k) => {
      const word = segment.words[k];
      // a subexpression or script block in a data token runs; Windows PowerShell 5.1 may split a native program's token at a `"`
      const plain = !/[$@]\(|[(){}]/.test(raw) && (roles?.cmdlet === true || splitsNoArgument);
      // a cd's target is recorded below; free text reading it again would move the shell twice
      if (cd && !/[$@]\(|[(){}]/.test(raw)) read.push([segment.offsets[k]!, segment.offsets[k]! + raw.length]);
      const token = tokenAt.get(segment.offsets[k]!);
      if (roleAt.get(segment.offsets[k]!) === 'folder' || (token !== undefined && switches.has(token))) return;
      if (exempt && roleAt.get(segment.offsets[k]!) === 'data' && plain) {
        read.push([segment.offsets[k]!, segment.offsets[k]! + raw.length]);
        return;
      }
      // `-Path:value` names its value after the colon
      const parameter = /^[-\u2013\u2014\u2015][\w-]+:(.+)$/s.exec(word ?? raw);
      const value = parameter?.[1] ?? word ?? raw;
      if (PS_PARAMETER.test(value) && parameter === undefined) return;
      // a computed token as written, its strings read as each PowerShell the tool may start reads them
      const redirected = k > 0 && /^[1-6*]?>>?$/.test(segment.raws[k - 1]!);
      const options: WordOptions = redirected ? { ancestors: true, writes: true } : cd && k > 0 ? { cd: true } : k === 0 ? { ancestors: true } : { ancestors: below.shallow !== true, ...below, ...(roles?.cmdlet ? { provider: true } : {}), ...(token === undefined ? {} : destinationWord(destination, token)) };
      const forms = word === undefined ? psEscapeForms(value) : [unquoted(value)];
      for (const form of forms) {
        scan.word(form, { ...options, bareIsName: k === 0 || names.has(segment.offsets[k]), glob: /[*?[]/.test(form), ...(word === undefined ? { shown: unquoted(value) } : {}) });
        if (expanding && token !== undefined && token > program && token !== searchString && WINDOWS_WILDCARD.test(form)) scan.word(form, { ...options, glob: true, windows: true });
      }
      // a known command's path is read in each form PowerShell gives it, which free text, its quotes and backticks dropped, would misread
      if (k > 0 && roles !== undefined && roleAt.get(segment.offsets[k]!) === 'path' && !/[$@]\(|[(){}]/.test(raw)) {
        read.push([segment.offsets[k]!, segment.offsets[k]! + raw.length]);
        for (const form of forms) scan.pieces(form, token === undefined ? {} : destinationWord(destination, token));
      }
    });
    destinationWrites(scan, destination, tokens.words.length, (k) => {
      const word = tokens.words[k];
      const value = word === undefined ? undefined : (/^[-\u2013\u2014\u2015][\w-]+:(.+)$/s.exec(word)?.[1] ?? word);
      // a pattern the provider or pwsh matches, an escape, or an array names other items
      return value === undefined || /[*?[\]`,]/.test(value) ? undefined : unquoted(value);
    }, (k) => {
      const word = tokens.words[k];
      const raw = tokens.raws[k]!;
      const value = /^[-\u2013\u2014\u2015][\w-]+:(.+)$/s.exec(word ?? raw)?.[1] ?? word ?? raw;
      return word === undefined ? psEscapeForms(value) : [unquoted(value)];
    });
    if (roles?.history || roles?.workTree) scan.repository(tokens.words.some(namesRepository), roles.workTree && follows);
    // a native command's input is what the statement before a pipe outputs, and the PowerShell tool starts with none
    const printed = segment.piped ? psPrintedText(segments[i - 1], scan) : [];
    const input = segment.piped ? (printed.length > 0 ? printed : undefined) : depth === 0 ? [] : undefined;
    for (const text of inner.texts) scan.withHomes(scan.homesOf(text.user), () => nestedText(text, scan, exempt, named, depth + 1, input));
    inputCode(inner.input ?? [], input, scan, named, depth);
    // what the statement before a pipe outputs is the text a shell or an interpreter after it runs; a shell host's only where it reads its commands from there
    const stdins = new Set([inner.stdin]);
    stdins.delete(undefined);
    if (segment.piped && (stdins.size > 0 || (roles?.stdin === 'code' && inner.host !== true))) {
      for (const fed of printed) {
        stdinText(fed, stdins, scan, false, named, depth + 1, inner);
        scan.code(fed);
      }
    }
    // PowerShell feeds a native command after `|` through a pipe; a script block's statements are fed none
    const root = cd ? undefined : implicitRoot(tokens.words, 'powershell', { stdin: named && segment.piped });
    if (root !== undefined) scan.word(root, listing ? { shallow: true, lists: true, follows, flat } : { ancestors: true, follows });
  }
  const free = unread(command, read);
  scan.pieces(free);
  scan.pieces(free.replace(/["'`^\u2018-\u201E]/g, ''));
  scan.cds(free);
  if (end === undefined) scan.names(command);
}

// The characters that end a path in a command's text.
const SEPARATORS = /[\s"'`;|&<>()=,\u2018-\u201E]+/;
const GLOB_CHARS = /[*?[{]/;
// A HEAD git 2.43 and 2.56 take: a ref below `refs/`, or a SHA-1 or SHA-256 object id. Each takes more, never less.
const GIT_HEAD = /^(?:ref:[ \t]*refs\/\S+|[0-9a-f]{40}|[0-9a-f]{64})\n?$/;

/** Whether a git word names the repository or its work tree elsewhere than discovery finds them (`--git-dir`, `--work-tree`). */
function namesRepository(word: string | undefined): boolean {
  return word !== undefined && /^--(?:git-dir|work-tree)(?:=|$)/.test(word);
}
// A variable or substitution still in a word: bash `$NAME`, `${...}`, `$(...)`, a backtick; PowerShell `$env:NAME`; cmd `%NAME%`.
const UNEXPANDED = /\$(?=[A-Za-z_{(]|env:)|`|%[A-Za-z_][\w()]*%/;
// The same in a PowerShell word, whose backticks `powershellText` has already read: one still there is a character of the path.
const PS_UNEXPANDED = /\$(?=[A-Za-z_{(]|env:)|%[A-Za-z_][\w()]*%/;
// A cmd word's computed part, which `cmdWord` writes for cmd's own (`COMPUTED_TEXT`); cmd expanded its `%NAME%` already.
const CMD_UNEXPANDED = /\$\(\)/;
// How many texts a computed word's readings may give; past it the word is undecided (`TextScan.readings`).
const MAX_TEXT_READINGS = 16;
// `expand`'s mark around the index of a variable's choices: a value the text assigns, or the one the shell inherited.
const CHOICE = '\u0005';

/** A value an assignment gives: literal text, text `literal` expands, appended to the value before it (`X+=`), or none any text gives. */
type AssignedValue = { readonly literal: string } | { readonly written: string } | { readonly appended: { readonly literal: string } | { readonly written: string } } | undefined;

/** The shell whose rules read a word: bash, PowerShell, or cmd for the words of cmd's own commands and the programs it starts. */
type ScanDialect = ShellKind | 'cmd';
// PowerShell's provider-qualified path, which opens the path after it.
const PROVIDER_PREFIX = /^(?:Microsoft\.PowerShell\.Core\\)?FileSystem::/i;
// Cygwin's and Git Bash's roots that lead back to `/`: `/proc/cygdrive/c` is `/cygdrive/c`, `/proc/self/root/x` is `/x`.
const PROC_ROOT = /^\/proc\/(?:self\/root\/|(?=cygdrive\/))/;
// A cd in any text, with its target when one follows before an operator or the line's end.
const CD_IN_TEXT = /(?<![\w.$-])(cd|pushd|chdir|sl|set-location|push-location)(?![\w.-])(?:[ \t]+(?:-\S+[ \t]+)*([^\s;&|()"'`<>-][^\s;&|()"'`<>]*))?/gi;
// What `expand` puts for a reference to the shell's folder (`$PWD`, `~+`, `~N`) and to its previous one (`$OLDPWD`, `~-`).
const SHELL_FOLDER = '\u0001';
const PREVIOUS_FOLDER = '\u0002';
// The variant of a previous-folder reference that stands for an OLDPWD the shell inherits, which stays unexpanded.
const INHERITED_OLDPWD = '${OLDPWD}';
// A word's start that names the shell's own folder, comparable: `$PWD/`, `${OLDPWD}/`, `~+/`, `~-/`, `~1/`.
const SHELL_FOLDER_PREFIX = /^(?:\$\{?(?:pwd|oldpwd|dirstack)\}?|~(?:[+-]\d*|\d+))\/$/i;
// A word naming a file or a folder: a separator, `~`, a leading `.`, or a drive.
const PATH_LIKE = /[\\/]|^~|^\.|^[A-Za-z]:$/;
// A word that may hold a Windows 8.3 short name (`MCP~1.JSO`), which names a file whatever folder it is opened in.
const SHORT_NAME = process.platform === 'win32' ? /~\d/ : /(?!)/;

interface WordOptions {
  /** A folder the word names above a control file reaches it: a parser word or a whole input value, never a piece of free text. */
  readonly ancestors?: boolean;
  /** The word is a `cd` target, which later words resolve against. */
  readonly cd?: boolean;
  /** The `cd` is the shell's own, which Git Bash runs through its runtime, never handing the target to Win32. */
  readonly builtin?: boolean;
  /** The word is a pattern the shell expands. */
  readonly glob?: boolean;
  /** The word as the command writes it, for a prompt about a path the check could not resolve. */
  readonly shown?: string;
  /** The word stands for more words than the check reads, any project-level control file below its literal folder among them. */
  readonly unbounded?: boolean;
  /** The word is a brace word's cover (`braceCover`): its `*` stands for literal text, which may name a file not there yet; `dot`: a leading dot too. */
  readonly cover?: { readonly dot: boolean };
  /** A piece of free text, which a program may open from any folder, its home's included, so a home path spelled from there counts. */
  readonly text?: boolean;
  /** A name alone (no separator, leading dot or control file's name) opens no file here: a command's name, which the shell looks up on PATH, or a tool's input value, as often text. */
  readonly bareIsName?: boolean;
  /** A piece of code, whose name alone a program may open in each folder the shell may be in. */
  readonly code?: boolean;
  /** The command reads nothing below a folder the word names: a listing prints its names, a reader of files refuses it. */
  readonly shallow?: boolean;
  /** The word is a listing's, which opens nothing in a folder another word names. */
  readonly lists?: boolean;
  /** A PowerShell cmdlet's path, which only PowerShell's provider expands. */
  readonly provider?: boolean;
  /** The word's command follows the links below a folder it walks (`followsLinks`), so it reaches where they lead. */
  readonly follows?: boolean;
  /** The folder a copy or move writes into (`destinationOf`), where its other words are not opened. */
  readonly destination?: boolean;
  /** With `shallow`: the command reads only what lies directly in a folder the word names (`listsBelow`), so it reaches only the links there. */
  readonly flat?: boolean;
  /** With `glob`: the program matches the word itself as Windows' FindFirstFile does (`windowsReading`), whatever the shell. */
  readonly windows?: boolean;
  /** The command writes the file the word names (`> file`), so a state file's block says so. */
  readonly writes?: boolean;
  /** Text a program reads back as written: no `~`, variable or substitution in it expands. */
  readonly literal?: boolean;
  /** How the top-level Git Bash text hands the word to the program that opens it (`TextScan.finish`). */
  readonly program?: ProgramChain;
  /** With `program`: the options of the argument's pieces, which a native program gets converted whole (`TextScan.resolveArgument`). */
  readonly pieces?: WordOptions;
  /** With `program`: a piece of an argument, which `pieces` reads instead where its program gets it converted. */
  readonly piece?: boolean;
}

/**
 * The values the word's own prefix and wrapper words give msys2-runtime's conversion settings (`conversionSettings`), and
 * `shell` where bash opens the word itself.
 */
interface ProgramChain {
  readonly settings: ReadonlyMap<string, ReadonlyArray<string | null>>;
  readonly shell?: boolean;
}

// msys2-runtime's settings that keep a native program's arguments as bash gave them (msys2_path_conv.cc, path.cc, spawn.cc).
const CONVERSION_SETTINGS = ['MSYS_NO_PATHCONV', 'MSYS2_ARG_CONV_EXCL', 'MSYS'];

/**
 * How a word is read while `finish` resolves it: `msys` through Git Bash's namespace, as its runtime opens it; `native` as a
 * Windows program gets it from the runtime (`resolveArgument`); `win32` as that program opens what it got.
 */
type Receiver = 'msys' | 'native' | 'win32';

// The most words one brace word may expand to before it counts as unbounded (`TextScan.patternWord`).
const MAX_BRACE_WORDS = 1024;
// A pattern word's escapes (ShellRedirect.pattern): each escaped character, and the `${NAME}` and `$()` parts kept whole.
const PATTERN_PIECE = /\\([\s\S])|\$\{[^}]*\}|\$\(\)|([\s\S])/g;
// `globText`'s mark before an escaped character: a NUL, which no argument, path or variable holds, so `globText` drops one in a word.
const ESCAPED = '\u0000';

// How far a walker that follows links reads at a folder, ordered: the links directly in it, by class; the links at every depth, by class (a listing); and also what lies below each (docs/link-index.md "The check").
const ENTRIES = 0;
const NAMES = 1;
const CONTENTS = 2;
type Reach = typeof ENTRIES | typeof NAMES | typeof CONTENTS;

/** The cds of one default-word reading (`TextScan.inCdScope`), inside the scope `around`; the outermost has none. */
interface CdScope {
  readonly around: CdScope | undefined;
}

/** The strictest control match of the paths a text names. */
class TextScan {
  match: ControlMatch | undefined;
  /** The strictest match without what a part the check cannot read may name (`unknownPart`). */
  certain: ControlMatch | undefined;
  /** While `unknownPart` adds what an unread part may name. */
  private possible = false;
  /** The strictest match of the words the command writes (`WordOptions.writes`). */
  written: ControlMatch | undefined;
  undecided = false;
  /** The default-word readings this decision has read (`defaultWordReadings`), bounded by MAX_DEFAULT_READINGS. */
  defaultReadings = 0;
  /** Their characters together, bounded by MAX_DEFAULT_READING_LENGTH. */
  defaultReadingLength = 0;
  /** While the text read now runs in a shell a wrapper may have started without some inherited variables (`DROPS_INHERITED`). */
  inheritedUnknown = false;
  /** Of those, while a wrapper's word may drop or replace HOME itself, which a user switch's home does not stand for. */
  homeUnknown = false;
  /** Of `undecided`: why a part only known at run time decides what the command opens (`cannotTell`), rather than a bound of the check. */
  unreadable: LocalizedText | undefined;
  /** While `finish` resolves a word the command writes. */
  private writing = false;
  private readonly index: ControlIndex;
  private readonly cwd: string;
  /** The shell that reads the words recorded now (`withDialect`), and while `finish` resolves a word, the one that read it. */
  private dialect: ScanDialect;
  private readonly home = os.homedir();
  private readonly seen = new Set<string>();
  private readonly assigned = new Map<string, string>();
  /** Every value the command assigns each variable (`readings`). */
  private readonly values = new Map<string, AssignedValue[]>();
  /** Each variable the command sets, as written, undefined where no text gives it (`settingOf`). */
  private readonly settings = new Map<string, string | undefined>();
  /** The variables a use may read as the shell inherited them (`inherits`), and those cmd's `set` sets, upper-cased (`cmdSets`). */
  private readonly inherited = new Set<string>();
  private readonly cmdSet = new Set<string>();
  /** The variables something the scan does not read as an assignment may set to any value (`computes`). */
  private readonly computed = new Set<string>();
  /** The variables `positionalText` names a text's positional parameters, which inherit no value, and how many texts it renamed. */
  private readonly parameters = new Set<string>();
  private parameterTexts = 0;
  /** The homes `~` and `$HOME` stand for in the words recorded now (`withHomes`). */
  private homes: readonly string[];
  private readonly bases: string[];
  /** Each base's spellings in Git Bash (`ShellFolder.spelled`), undefined for one its runtime spells through its mounts. */
  private readonly baseSpellings = new Map<string, Set<string | undefined>>();
  /** The cd targets, one per cd in the order the text gives them, with the homes `~` may be, and the other words, each with its home, which `finish` resolves. */
  private readonly cdTargets: { readonly written: string; readonly homes: readonly string[]; readonly dialect: ScanDialect; readonly builtin: boolean; readonly scope: CdScope }[] = [];
  /** The scope the cds recorded now lead from (`inCdScope`). */
  private cdScope: CdScope = { around: undefined };
  private readonly pending: { readonly written: string; readonly options: WordOptions; readonly home: string; readonly dialect: ScanDialect }[] = [];
  /** A command reads the history or work tree of the repository a folder of the text lies in; `unknownRepository`: of one the check cannot place. */
  private readsRepository = false;
  private unknownRepository = false;
  /** A command that copies the work tree follows the links below it. */
  private followsRepository = false;
  /** The words that hold only where one of their files is no regular file (`wordUnlessFiles`): a walker's root beside a `<` file, a copy's destination. */
  private readonly unlessFiles: { readonly written: string; readonly files: readonly string[]; readonly options: WordOptions; readonly dialect: ScanDialect }[] = [];
  /** The folders a walker that follows links reaches, each with how far it reads there (`WordOptions.follows`). */
  private readonly followed = new Map<string, Reach>();
  /** The same for folders only a part the check cannot read may name (`possibly`), whose links are judged as possible. */
  private readonly possiblyFollowed = new Map<string, Reach>();
  /** Of `followed`, the folders a copy writes into by names, or below by folders, it cannot spell out, whose links count with what lies below them. */
  private readonly writtenInto = new Set<string>();
  private readonly links: LinkReads | undefined;
  private readonly mayWrite: boolean;
  /** The absolute folders the command's words name, and the names of control files among its words, which `finish` joins. */
  private readonly folders = new Set<string>();
  private readonly entryNames = new Set<string>();
  /** The relative words, each with whether its command may walk it and how far it follows its links, and the folders they resolve to, which `finish` also joins. */
  private readonly relatives = new Map<string, { walks: boolean; reach: Reach | undefined }>();
  private readonly relativeFolders = new Set<string>();
  /** Of `folders` and `relativeFolders`, whether only a copy's or move's destination named each (`WordOptions.destination`). */
  private readonly destinationOnly = new Map<string, boolean>();
  /** The session folder and its personal folder, canonical and comparable. */
  private readonly workFolders: ReadonlySet<string>;
  private readonly entries: readonly ControlEntry[];
  private readonly entryFileNames: ReadonlySet<string>;
  private readonly tails: readonly { readonly tail: string; readonly entry: ControlEntry }[];
  private checks = 0;
  /** A cd led to a folder the check cannot name, so a relative word may be opened anywhere. */
  private unknownFolder = false;
  /** Of those, one whose drive no text before its unknown part fixes, so a word rooted without a drive may open on any drive. */
  private unknownDrive = false;
  /** The folder whose drive a word rooted without one opens on before any cd: the one the program starts in. */
  private readonly driveFolder: string;
  /** A cd may have led into the folder an inherited OLDPWD names, which may hold any credential. */
  private inheritedFolder = false;
  private readonly reach = new Map<string, boolean>();
  /** Each target's class, and the targets whose contents were judged, read once per call. */
  private readonly classified = new Map<string, ControlMatch | undefined>();
  private readonly walked = new Set<string>();
  /** The environment the scanned program starts with, each variable looked up once per call: on win32 a lookup lists the whole environment. */
  private readonly inheritedEnvironment: Readonly<Record<string, string | undefined>>;
  private readonly environment = new Map<string, string | undefined>();
  private readonly gitBash: ShellMounts | undefined;
  private gitBashPaths: GitBashNamespace | undefined;
  /** While `finish` resolves a word: how it is read (`Receiver`); undefined, every way. */
  private receiver: Receiver | undefined;

  /**
   * `links`: where the links below a folder lead; without them a walker that follows links is judged by the paths it names.
   * `gitBash`: the mounts of the Git Bash that runs the scan's bash text, which places its `/`-separated words (`targetsOf`).
   * `driveFolder`: the folder the program starts in, whose drive a word rooted without one opens on: a shell's `cwd`, and this
   * process's folder for a tool that resolves such a word with `path.resolve`. `environment`: the one the program starts with.
   * `mayWrite`: the command is not proven read-only, so it may make a file under any name it computes.
   */
  constructor(index: ControlIndex, cwd: string, dialect: ShellKind, links?: LinkReads, gitBash?: ShellMounts, driveFolder = process.cwd(), environment: Readonly<Record<string, string | undefined>> = process.env, mayWrite = false) {
    this.index = index;
    this.cwd = cwd;
    this.dialect = dialect;
    this.links = links;
    this.gitBash = gitBash;
    this.driveFolder = driveFolder;
    this.inheritedEnvironment = environment;
    this.mayWrite = mayWrite;
    this.bases = [cwd];
    this.baseSpellings.set(cwd, new Set([undefined]));
    this.homes = [this.home];
    this.workFolders = new Set([cwd, personalConfigRoot(cwd)].map((folder) => comparable(index.canonical(folder))));
    this.entries = index.entries();
    this.entryFileNames = new Set(this.entries.map((entry) => comparable(path.basename(entry.path))));
    this.tails = homeTails(this.entries, this.home);
  }

  private get unexpanded(): RegExp {
    return this.dialect === 'powershell' ? PS_UNEXPANDED : this.dialect === 'cmd' ? CMD_UNEXPANDED : UNEXPANDED;
  }

  /** Git Bash's namespace where the words recorded now are its bash's; its `/tmp` is GetTempPathW's folder in this environment. */
  private get msys(): GitBashNamespace | undefined {
    if (this.dialect !== 'bash' || this.gitBash === undefined) return undefined;
    if ('unlocated' in this.gitBash) {
      this.cannotTell(UNLOCATED_SHELL);
      return undefined;
    }
    if ('unreadable' in this.gitBash) {
      this.cannotTell(unreadFstab(this.gitBash.unreadable.file, this.gitBash.unreadable.error));
      return undefined;
    }
    this.gitBashPaths ??= gitBashNamespace(this.gitBash, ['TMP', 'TEMP', 'USERPROFILE', 'SystemRoot'].map((name) => this.variable(name)).find((value) => value !== undefined));
    return this.gitBashPaths;
  }

  /**
   * How the top-level Git Bash text hands a word to what opens it: `shell` for a word bash opens itself through its runtime,
   * `program` for one a command name gets, whatever program the name runs when the command runs; undefined, every way, for a
   * pattern, which bash expands before any program gets it, and outside Git Bash.
   */
  private openerOf(options: WordOptions): 'shell' | 'program' | undefined {
    const chain = options.program;
    if (chain === undefined || options.glob === true || this.msys === undefined) return undefined;
    return chain.shell === true ? 'shell' : 'program';
  }

  /**
   * A word a Windows program may get from Git Bash: converted as msys2-runtime converts it, its text, each path it placed and
   * each piece read as Win32 reads them, and as written too where the runtime may keep it (`argumentKeptAsWritten`); every way
   * where a part is only known at run time or the conversion meets a path the namespace cannot place.
   */
  private resolveArgument(expanded: string, options: WordOptions): void {
    const plain = unmarked(expanded);
    const msys = this.msys!;
    const conversion = this.unexpanded.test(plain) ? undefined : msysArgument(plain, (posix) => msys.argument(posix));
    const saved = this.receiver;
    try {
      if (conversion === undefined) {
        this.receiver = undefined;
        this.resolveExpanded(expanded, options);
        return;
      }
      this.receiver = 'win32';
      const pieces = options.pieces;
      for (const text of this.argumentKeptAsWritten(plain, options.program!) ? [conversion.text, expanded] : [conversion.text]) {
        this.resolveExpanded(text, options);
        if (pieces !== undefined) for (const piece of text.split(SEPARATORS)) if (piece !== '' && !this.undecided) this.resolveExpanded(piece, pieces);
      }
      for (const converted of conversion.paths) this.resolveExpanded(converted, pieces ?? {});
    } finally {
      this.receiver = saved;
    }
  }

  /**
   * Whether msys2-runtime may hand `arg` to a Windows program as written, in the shell's environment or one a program of the
   * command gives the next (`conversionSettings`): MSYS_NO_PATHCONV set, an MSYS2_ARG_CONV_EXCL entry matching it
   * (`argumentKept`), or an fstab mount that may start the program as the runtime's own (`GitBashMounts.cygexec`) with MSYS's
   * `wincmdln`; also where the check cannot read a value.
   */
  private argumentKeptAsWritten(arg: string, chain: ProgramChain): boolean {
    const may = (name: string, test: (value: string) => boolean): boolean => [...this.shellSettings(name), ...(chain.settings.get(name) ?? [])].some((value) => value === null || (value !== undefined && test(value)));
    const cygexec = this.gitBash !== undefined && !('unreadable' in this.gitBash) && !('unlocated' in this.gitBash) && this.gitBash.cygexec;
    // any value, an empty one included, turns conversion off
    return may('MSYS_NO_PATHCONV', () => true)
      || may('MSYS2_ARG_CONV_EXCL', (value) => argumentKept(arg, value))
      || (cygexec && may('MSYS', (value) => /wincmdln/i.test(value)));
  }

  /**
   * The values conversion setting `name` may hold in the shell when it starts a program: the inherited one (undefined: unset) and
   * each the text assigns; null for one the check cannot read, or where the environment holds the name in another case, which
   * the runtime may keep apart.
   */
  private shellSettings(name: string): Array<string | null | undefined> {
    const keys = envSpellings(this.inheritedEnvironment, name, process.platform);
    const inherited = keys.length === 0 ? undefined : keys.length === 1 && keys[0] === name ? (this.inheritedEnvironment[name] ?? '') : null;
    const assigned = (this.values.get(name) ?? []).map((value) => (value !== undefined && 'literal' in value ? value.literal : null));
    return [inherited, ...assigned, ...(this.computed.has(name) ? [null] : [])];
  }

  /** An inherited variable's value as the shell reading the words gives it: Git Bash's runtime respells some (`gitBashValue`). */
  private bashValue(name: string, value: string): string | undefined {
    const msys = this.msys;
    return msys === undefined ? value : gitBashValue(name, value, msys.spelled);
  }

  /** A word's text as the file system reads it (`pathSpelling`); Git Bash's own links are read where it is placed (`targetsOf`). */
  private spelling(text: string): string {
    return this.msys === undefined ? pathSpelling(text) : text.replace(PROVIDER_PREFIX, '');
  }

  /** `word` against `base` as the shell's programs may open it (`placements`). */
  private targetsOf(word: string, base: string): string[] {
    return [...new Set(this.placements(word, base, false).map((folder) => folder.path))];
  }

  /**
   * `word` against `base` as the shell's programs may open it, docs/invariants.md "Permissions and plan mode": as Win32 opens
   * text no runtime converts (`shellTargets`), and in Git Bash, for a word written with `/` alone, also as its runtime walks it
   * and as a native program gets it converted, a relative one from each spelling bash gives the base, which the mounts may place
   * elsewhere (`cd /; cat c/x` is `C:\x`); a `cd` target gets bash's logical and `cd -P` readings, each with the spelling bash
   * then gives it. A word read as Git Bash's runtime opens it (`receiver` `msys`) gets the runtime's walk, and the drive
   * another Cygwin runtime or WSL places `/cygdrive/c` and `/mnt/c` on; one a Windows program got (`win32`) Win32's reading
   * alone. A descriptor device is no file; a reading the namespace cannot place leaves the call undecided.
   */
  private placements(word: string, base: string | ShellFolder, cd: boolean, builtin = false): ShellFolder[] {
    const msys = this.msys;
    const absolute = word.startsWith('/');
    const receiver = cd ? undefined : this.receiver;
    const natives = this.runtimeCd(word, builtin) ? posixDrivePath(word) : shellTargets(word, typeof base === 'string' ? base : base.path, receiver !== 'win32');
    // the runtime reads a word with a drive or a `\` the Win32 way (path.cc `normalize_posix_path`); a `//` one is a share
    if (msys === undefined || receiver === 'win32' || /^[A-Za-z]:|\\|^\/\//.test(word)) return natives.map((native) => ({ path: native }));
    const found: ShellFolder[] = [];
    const placed = (spelled: string | undefined, native: string | undefined): void => {
      if (spelled === undefined || native === undefined) this.cannotTell();
      else found.push({ path: native, spelled });
    };
    for (const spelling of absolute ? [''] : this.spellingsOf(base, msys)) {
      const posix = msys.unlinked(absolute ? word : `${spelling.replace(/\/+$/, '')}/${word}`);
      if (!posix.split('/').includes('..') && msys.isDevice(posix)) continue;
      if (cd) placed(path.posix.normalize(posix), msys.native(path.posix.normalize(posix)));
      else if (receiver !== 'msys') placed(posix, msys.native(posix));
      const physical = this.index.physical(posix, msys);
      placed(physical, physical === undefined ? undefined : msys.native(physical));
    }
    // bash's own cd places its target through the runtime alone, so a folder it reaches keeps bash's spellings
    if (cd) return found;
    // a native program's text keeps `..`, which Win32 collapses
    const readings = found.map((folder) => (cd ? folder : { path: path.win32.resolve(folder.path) }));
    if (receiver === 'msys') return [...(/^\/[A-Za-z](?:\/|$)/.test(word) ? [] : posixDrivePath(word)).map((native) => ({ path: native })), ...readings];
    // a folder a runtime reading reaches keeps bash's spellings alone, never one respelled through the mounts
    return [...natives.filter((native) => !readings.some((folder) => folder.path === native)).map((native) => ({ path: native })), ...readings];
  }

  /**
   * The folders an absolute word is placed from: the starting folder, except on win32 for a word rooted without a drive, which
   * opens on the drive of the folder its program runs in, the starting one or one a cd led to, one folder for each drive.
   */
  private absoluteBases(word: string): string[] {
    if (process.platform !== 'win32' || !DRIVELESS_ROOT.test(word)) return [this.cwd];
    const byDrive = new Map<string, string>();
    for (const folder of [this.driveFolder, ...this.bases.slice(1)]) {
      const drive = path.win32.parse(folder).root.toLowerCase();
      if (!byDrive.has(drive)) byDrive.set(drive, folder);
    }
    return [...byDrive.values()];
  }

  /**
   * After a cd to a folder on a drive the check cannot name, the drives a word rooted without one may open a control file on:
   * each a control entry lies on, as `C:` or `\\server\share`; none otherwise.
   */
  private unknownDrives(word: string): string[] {
    if (!this.unknownDrive || process.platform !== 'win32' || !DRIVELESS_ROOT.test(word)) return [];
    return [...new Set(this.entries.map((entry) => path.win32.parse(entry.path).root.replace(/[\\/]$/, '')))];
  }

  /**
   * Whether Git Bash's runtime alone places a target of the shell's own cd (`WordOptions.builtin`), one written with `/` alone:
   * bash moves itself, so Win32 never opens it, and only WSL's `/mnt/c` reading stays beside the mounts.
   */
  private runtimeCd(word: string, builtin: boolean): boolean {
    return builtin && this.msys !== undefined && word.startsWith('/') && !/\\|^\/\//.test(word);
  }

  /** The spellings Git Bash gives `base`: a cd's (`ShellFolder.spelled`), else its Windows path through the mounts. */
  private spellingsOf(base: string | ShellFolder, msys: GitBashNamespace): string[] {
    const spellings = typeof base === 'string' ? (this.baseSpellings.get(base) ?? [undefined]) : [base.spelled];
    const basePath = typeof base === 'string' ? base : base.path;
    return [...new Set([...spellings].map((spelled) => spelled ?? msys.spelled(basePath)))];
  }

  /**
   * `targets` of a walker, and in Git Bash the folders mounted below them, which its walk reaches too, and every drive where it
   * reaches the cygdrive folder; none in the reading a Windows program gets, which walks Windows' folders. A walk reaching `/proc`'s links as far
   * as `reach` follows them is undecided (`reachesProc`).
   */
  private walkedTargets(targets: readonly string[], reach?: Reach): string[] {
    const msys = this.msys;
    if (msys === undefined || this.receiver === 'win32') return [...targets];
    if (reach !== undefined && targets.some((target) => msys.reachesProc(target, reach === ENTRIES))) this.cannotTell();
    const drives = targets.some((target) => msys.reachesDrives(target)) ? this.entries.map((entry) => path.win32.parse(entry.path).root) : [];
    const mounted = targets.flatMap((target) => {
      const below = msys.mountsBelow(target);
      if (below === undefined) this.cannotTell();
      return below ?? [];
    });
    return [...new Set([...targets, ...mounted, ...drives])];
  }

  /** The shell reading the words recorded now. */
  get shell(): ScanDialect {
    return this.dialect;
  }

  /** What the command opens depends on a part only known when it runs: the call is undecided, a specific `reason` kept over the general one. */
  cannotTell(reason: LocalizedText = UNREADABLE_TEXT): void {
    this.undecided = true;
    if (this.unreadable === undefined || this.unreadable === UNREADABLE_TEXT) this.unreadable = reason;
  }

  /** The folder the shell starts in, where no cd moved it so far and splitting or globbing keeps it one word. */
  startFolder(): string | undefined {
    const folder = this.shellFolder();
    return folder !== undefined && !/[\s*?[]/.test(folder) ? folder : undefined;
  }

  /** The folder the shell starts in, where no cd moved it so far. */
  shellFolder(): string | undefined {
    return this.cdTargets.length === 0 ? this.cwd : undefined;
  }

  /** `run`'s cds form a scope: they lead on from the folders the scopes around it reach, and no cd outside it leads on from theirs. */
  inCdScope(run: () => void): void {
    const saved = this.cdScope;
    this.cdScope = { around: saved };
    try {
      run();
    } finally {
      this.cdScope = saved;
    }
  }

  /** `run`'s words read as `dialect` reads them: text one shell gives another (`pwsh -Command`, `bash -c`). */
  withDialect<T>(dialect: ScanDialect, run: () => T): T {
    const saved = this.dialect;
    this.dialect = dialect;
    try {
      return run();
    } finally {
      this.dialect = saved;
    }
  }

  /** A literal assignment the command makes, which its later words may expand; `append`: `X+=`, after the value before it. */
  assign(name: string, value: string, append = false): void {
    this.assigned.set(name, append ? (this.assigned.get(name) ?? this.variable(name) ?? '') + value : value);
  }

  /** A variable the command sets, as written; undefined where no text gives its value. */
  set(name: string, written: string | undefined): void {
    this.settings.set(name, written);
  }

  /** One value the command assigns `name` where it runs. */
  assignValue(name: string, value: AssignedValue): void {
    this.values.set(name, [...(this.values.get(name) ?? []), value]);
  }

  /** Some use of `name` may read the value the shell inherited, as no assignment of the text certainly ran before it (`markInheritedUses`). */
  inherits(name: string): void {
    if (!this.parameters.has(name)) this.inherited.add(name);
  }

  /**
   * Bash text with each positional parameter outside single quotes (`$0`..`$9`, `${N}`, `$@`, `$*`, `$#`) as a variable of its
   * own (`renamedParameters`), which holds only the values the words `args` give, each word's choices (undefined where computed),
   * and `rest`: the items xargs appends after them, undefined where unknown, null for none. `name` is `$0` where no word gives
   * it. A use where the text may have moved them is computed (`movedFrom`).
   */
  positionalText(text: string, args: ReadonlyArray<ReadonlyArray<string | undefined>>, rest: readonly string[] | undefined | null, name: string | undefined): string {
    const prefix = `_DAMOCLES_ARG${++this.parameterTexts}_`;
    const renamed = renamedParameters(text, prefix, movedFrom(text));
    const appended = (none: string | undefined): Array<string | undefined> => (rest === null ? [none] : rest === undefined ? [undefined, none] : [...rest, none]);
    const choices = (parameter: string): Array<string | undefined> => {
      if (parameter === 'MOVED') return [undefined];
      if (parameter === 'COUNT') return rest === null ? [String(Math.max(args.length - 1, 0))] : [undefined];
      if (parameter === 'ALL') {
        const listed = args.slice(1);
        const single = listed.every((each) => each.length === 1);
        // glued to other text, several words split where no single choice does
        const all = [...listed.flat(), ...(single ? [listed.map((each) => each[0]).join(' ')] : []), ...(listed.length > 1 || rest !== null || !single ? [undefined] : [])];
        return rest === null ? all : [...all, ...appended('')];
      }
      const at = Number(parameter);
      return at < args.length ? [...args[at]!] : appended(at === 0 ? name : '');
    };
    for (const [variable, parameter] of renamed.matchAll(new RegExp(`(?<=\\$\\{)${prefix}(\\w+)(?=\\})`, 'g'))) {
      if (this.parameters.has(variable)) continue;
      this.parameters.add(variable);
      for (const value of new Set(choices(parameter!))) this.assignValue(variable, value === undefined ? undefined : { literal: value });
    }
    return renamed;
  }

  /** Something the scan does not read as an assignment may set `name` (`markInheritedUses`): any value, beside each assigned and the inherited one. */
  computes(name: string): void {
    this.computed.add(name);
    this.inherited.add(name);
  }

  /** The value `name` has in the environment the shell tools start with. */
  inheritedValue(name: string): string | undefined {
    return this.variable(name);
  }

  /** Whether something the scan does not read as an assignment may set `name` (`computes`), so no value of it is known. */
  computesValue(name: string): boolean {
    return this.computed.has(name);
  }

  /** Whether the command may set `name` itself. */
  assigns(name: string): boolean {
    return this.settings.has(name) || this.computed.has(name);
  }

  /**
   * The name a PowerShell `$env:NAME` reads and sets: on Windows a variable the command sets in any case, else the spelling the
   * inherited environment holds, which a bash text the command starts reads (`$ENV:temp` is bash's `$TEMP`).
   */
  environmentKey(name: string): string {
    if (process.platform !== 'win32') return name;
    const upper = name.toUpperCase();
    return [...this.values.keys(), ...this.computed].find((key) => key.toUpperCase() === upper) ?? envSpellings(this.inheritedEnvironment, name, 'win32')[0] ?? name;
  }

  /** A variable cmd's `set` sets, whose `%NAME%` a later expansion may read as any value. */
  cmdSets(name: string): void {
    this.cmdSet.add(name.toUpperCase());
  }

  /**
   * Each value `name` may hold where a use reads it: each value the command assigns it, each `X+=` after each of them, `unread`
   * for a value no text gives or one something the scan does not read may set (`computes`), and `inherited` where a use may
   * read the inherited value (`inherits`).
   */
  private choicesOf(name: string, inherited: string, read: (written: string) => string | undefined, unread: string): Set<string> {
    const given = this.values.get(name) ?? [];
    const choices = new Set(this.inherited.has(name) ? [inherited] : []);
    if (this.computed.has(name)) choices.add(unread);
    for (const value of given) {
      if (value === undefined) choices.add(unread);
      else if (!('appended' in value)) choices.add('literal' in value ? value.literal : read(value.written) ?? unread);
    }
    // an append may follow any assignment, or none
    for (const value of given) {
      if (value === undefined || !('appended' in value)) continue;
      const suffix = 'literal' in value.appended ? value.appended.literal : read(value.appended.written) ?? unread;
      for (const before of [...choices, this.variable(name) ?? '']) choices.add(before + suffix);
    }
    return choices;
  }

  /**
   * Each text a word written with `${NAME}` parts may be where it runs: a variable the command may set as each value it may
   * hold (`choicesOf`, UNREAD_TEXT for a value no text gives), the inherited one this environment's as the shell gives it (`bashValue`), else empty text, or as
   * written for a word. `text`: the result is shell text a shell parses again, so the rest is expanded too (`literal`);
   * otherwise the rest stays as written. Undefined past MAX_TEXT_READINGS.
   */
  readings(written: string, { text }: { readonly text: boolean }): string[] | undefined {
    const names = [...new Set([...written.matchAll(/\$\{([A-Za-z_]\w*)\}/g)].map((match) => match[1]!))].filter((name) => this.values.has(name) || this.computed.has(name));
    // each assigned variable stands apart while the rest is read, so a value is never expanded a second time
    const masked = names.reduce((all, name, k) => all.replaceAll(`\${${name}}`, `\u0003${k}\u0003`), written);
    const read = (value: string): string | undefined => this.literal(value);
    let texts = [text ? read(masked) ?? masked : masked];
    for (const [k, name] of names.entries()) {
      // a word keeps an unset variable as written, which `expand` reads as the scan reads one no text assigns
      const inherited = this.variable(name);
      const bash = inherited === undefined ? undefined : (this.bashValue(name, inherited) ?? UNREAD_TEXT);
      const choices = this.choicesOf(name, bash ?? (text ? '' : `\${${name}}`), read, UNREAD_TEXT);
      texts = texts.flatMap((all) => [...choices].map((choice) => all.replaceAll(`\u0003${k}\u0003`, choice)));
      if (texts.length > MAX_TEXT_READINGS) return undefined;
    }
    return texts;
  }

  /**
   * A word written with `${NAME}` parts, as each text the command's assignments give it (`readings`), a value no text gives
   * computed; `globs`: an unquoted value, which bash expands as a pattern. Past MAX_TEXT_READINGS the call is undecided.
   */
  assignedWord(written: string, globs: boolean, options: WordOptions): void {
    const texts = this.readings(written, { text: false });
    if (texts === undefined) {
      this.undecided = true;
      return;
    }
    // bash splits an unquoted value at each character IFS holds
    const separators = globs ? this.fieldSeparators() : undefined;
    if (separators === null) {
      this.cannotTell();
      return;
    }
    for (const text of texts) {
      const word = text.replaceAll(UNREAD_TEXT, '$()');
      const fields = separators === undefined ? [word] : [word, ...word.split(new RegExp(`[${separators.replace(/[\\\]^-]/g, '\\$&')}]`)).filter((field) => field !== '' && field !== word)];
      for (const field of fields) {
        this.word(field, options);
        if (globs && !options.cd && field !== written && /[*?[]/.test(field)) this.word(field, { ...options, glob: true });
      }
    }
  }

  /** The characters each value IFS may hold gives, where the command sets it; null where one is computed. */
  private fieldSeparators(): string | null | undefined {
    if (!this.changes('IFS')) return undefined;
    const values = [...this.choicesOf('IFS', ' \t\n', (value) => this.literal(value), UNREAD_TEXT)];
    return values.some((value) => value.includes(UNREAD_TEXT)) ? null : [...new Set(values.join(''))].join('');
  }

  /**
   * What cmd's `%NAME%` gives (`parseCmdLine`): the command's own setting, else this environment's, matched without case;
   * computed where either may stand (`inherits`) and they differ, or after cmd's own `set`.
   */
  cmdVariable(name: string): CmdVariable {
    const upper = name.toUpperCase();
    if (this.cmdSet.has(upper) || [...this.computed].some((key) => key.toUpperCase() === upper)) return 'computed';
    const own = [...this.settings].find(([key]) => key.toUpperCase() === upper);
    if (own !== undefined) {
      const value = own[1] === undefined ? undefined : this.withDialect('bash', () => this.literal(own[1]!));
      const inherits = [...this.inherited].some((key) => key.toUpperCase() === upper);
      return value === undefined || (inherits && this.variable(name) !== value) ? 'computed' : { value };
    }
    const value = this.variable(name);
    return value === undefined ? 'unset' : { value };
  }

  /** A variable as a program the command runs reads it: as the command sets it (`environment` false), or this process's; undefined when unset. */
  settingOf(name: string): { readonly value: string | undefined; readonly environment: boolean } | undefined {
    if (this.computed.has(name)) return { value: undefined, environment: false };
    // a program run before the command's assignment, or where it does not run, reads this environment's value
    if (this.settings.has(name)) return { value: [undefined, this.settings.get(name)].includes(this.variable(name)) ? this.settings.get(name) : undefined, environment: false };
    const value = this.variable(name);
    return value === undefined ? undefined : { value, environment: true };
  }

  /**
   * A word's one text with `~` and the variables the check can read expanded; undefined where more than one or a computed part remains.
   * In Git Bash an inherited variable reads as its runtime gives it (`bashValue`), so `$TEMP` is `/tmp` and `$USERPROFILE` keeps `\`.
   */
  literal(written: string): string | undefined {
    const expansions = this.expansions(written, this.home);
    return expansions.length === 1 && !this.unexpanded.test(unmarked(expansions[0]!)) ? expansions[0] : undefined;
  }

  /** The text of a configuration file a program opens at an absolute path, read off the host thread; undefined for a relative path or one that cannot be read. */
  configText(file: string): string | undefined {
    if (!isAbsoluteSpelling(file)) return undefined;
    // a path rooted without a drive opens on the drive of the folder the shell is in, which a cd before it may change
    if (process.platform === 'win32' && DRIVELESS_ROOT.test(file) && this.shellFolder() === undefined) return undefined;
    // the program may open any reading of the path, so readings that differ or one that cannot be read give no one text
    const texts = new Set(this.absoluteBases(file).flatMap((base) => this.targetsOf(file, base)).map((target) => this.index.text(target)));
    return texts.size === 1 ? ([...texts][0] ?? undefined) : undefined;
  }

  /** `run`'s words read with `~` and `$HOME` standing for each of `homes`. */
  withHomes(homes: readonly string[], run: () => void): void {
    const saved = this.homes;
    this.homes = homes;
    try {
      run();
    } finally {
      this.homes = saved;
    }
  }

  /** The homes a command run as `user` sees as `~` and `$HOME` (`UserSwitch.home`); this user's for none. */
  homesOf(user: UserSwitch | undefined): readonly string[] {
    if (user === undefined || user.home === 'own') return this.homes;
    const target = this.loginHome(user);
    return user.home === 'target' ? [target] : [...new Set([...this.homes, target])];
  }

  /**
   * The home of `user` in the system's user database, read off the host thread. This user, a computed name and a user the database
   * does not name have this user's home, the cautious reading; so has every user on Windows, whose sudo runs as the same user.
   */
  loginHome(user: UserSwitch): string {
    const database = userDatabase();
    const text = user.name === undefined || database === undefined ? null : this.index.text(database);
    const found = text === null ? undefined : userIn(text, user.name!);
    return found === undefined || found.uid === String(process.getuid?.()) ? this.home : found.home;
  }

  /**
   * A command reads the history (`git log`) or the work tree (`git add -A`) of the repository each folder of the text lies in;
   * `unknown`: of one its words or environment name elsewhere.
   */
  repository(unknown: boolean, follows: boolean): void {
    this.readsRepository = true;
    this.unknownRepository ||= unknown;
    this.followsRepository ||= follows;
  }

  /** Pieces never name a folder above a control file or a pattern; `options` default to free text's (`WordOptions.text`). */
  pieces(text: string, options: WordOptions = { text: true }): void {
    for (const piece of text.split(SEPARATORS)) if (piece !== '') this.word(piece, options);
  }

  /** A cd anywhere in free text (a script given to a program the scan does not parse) makes a base. */
  cds(text: string): void {
    for (const [, , target] of text.matchAll(CD_IN_TEXT)) this.word(target === undefined ? '~' : target, { cd: true });
  }

  /**
   * Code given to a program: its pieces as written, without quotes, and with bash's backslash escapes read (`.dam\ocles`).
   * `names`: a name alone among them is a name the code may open (`WordOptions.code`); free text's may be a command's name.
   */
  code(text: string, names = true): void {
    const options: WordOptions = names ? { text: true, code: true } : { text: true };
    this.pieces(text, options);
    this.pieces(text.replace(/["'`^\u2018-\u201E]/g, ''), options);
    this.pieces(text.replace(/\\([\s\S])/g, '$1'), options);
  }

  /**
   * A bash word the parser gives as a pattern (`ShellRedirect.pattern`): each word its braces expand to, as bash expands them
   * without reading the disk, is text, or a pattern where a `*`, `?` or `[` is live. Past MAX_BRACE_WORDS it is its cover
   * (`braceCover`), and where no cover holds, unbounded.
   */
  patternWord(pattern: string, options: WordOptions): void {
    const words = braceExpansion(pattern, MAX_BRACE_WORDS);
    if (words === undefined) {
      const covered = braceCover(pattern);
      if (covered !== undefined) {
        const cover = namedVariables(covered.cover);
        this.word(globText(cover), { ...options, glob: true, cover: { dot: covered.dot }, shown: patternLiteral(pattern) });
        // its words as written, each `*` text no `/` is in, so a `..` after one collapses as it does in each word
        if (!options.cd) this.word(patternLiteral(cover), { ...options, shown: patternLiteral(pattern) });
        return;
      }
      // every word it gives starts with the text before its first live character and ends with the text after its last `}`
      const literal = patternLiteral(pattern.slice(0, liveAt(pattern, '{*?[$')));
      const tail = pattern.slice(lastLiveAt(pattern, '}') + 1);
      const suffix = liveAt(tail, '{*?[$') < tail.length ? '' : patternLiteral(tail);
      this.word(`${literal}$()${suffix}`, { ...options, unbounded: true, shown: patternLiteral(pattern) });
      return;
    }
    for (const expanded of words) {
      if (expanded === '') continue;
      const word = namedVariables(expanded);
      const live = liveAt(word, '*?[') < word.length;
      const numbered = processIdPattern(word, false);
      const shown = patternLiteral(word);
      if (live) this.word(globText(numbered), { ...options, glob: true, shown });
      if (live && options.cd) continue;
      // a pattern that matches nothing reaches the program as written, where Win32 or the program may collapse its `..`
      if (numbered === word) this.word(shown, options);
      else this.word(globText(processIdPattern(word, true)), { ...options, glob: true, shown });
    }
  }

  /** A word `finish` records where one of `files` (none: never) may be no regular file in a folder the shell may be in. */
  wordUnlessFiles(written: string, files: readonly string[], options: WordOptions): void {
    if (files.length > 0) this.unlessFiles.push({ written, files, options, dialect: this.dialect });
  }

  /** Records a word; `finish` resolves every word but a cd once, against every folder any cd of the text leads to, in any order. */
  word(written: string, options: WordOptions): void {
    this.record(written, options);
    // pwsh's FileSystem provider reads `\` as `/` on Linux and macOS too, while a native program it starts gets the word as written
    if (this.dialect === 'powershell' && process.platform !== 'win32' && written.includes('\\')) this.record(written.replaceAll('\\', '/'), options);
  }

  private record(written: string, options: WordOptions): void {
    const flags = `${this.dialect === 'powershell' ? 'P' : this.dialect === 'cmd' ? 'C' : ''}${options.windows ? 'w' : ''}${options.ancestors ? 'a' : ''}${options.glob ? 'g' : ''}${options.unbounded ? 'u' : ''}${options.cover === undefined ? '' : options.cover.dot ? 'V' : 'v'}${options.text ? 't' : ''}${options.bareIsName ? 'n' : ''}${options.code ? 'k' : ''}${options.shallow ? 's' : ''}${options.lists ? 'l' : ''}${options.provider ? 'p' : ''}${options.follows ? 'f' : ''}${options.destination ? 'd' : ''}${options.flat ? 'F' : ''}${options.writes ? 'W' : ''}${options.literal ? 'L' : ''}${options.piece ? 'q' : ''}${options.program === undefined ? '' : JSON.stringify([options.program.shell === true, [...options.program.settings], options.pieces ?? null])}`;
    // each cd is a step of its own, since a repeated one moves the shell again (`cd ..; cd ..`)
    if (options.cd) {
      this.cdTargets.push({ written, homes: this.homes, dialect: this.dialect, builtin: options.builtin === true, scope: this.cdScope });
      return;
    }
    for (const home of this.homes) {
      const key = `${flags}:${home}\0${written}`;
      if (this.seen.has(key)) continue;
      this.seen.add(key);
      this.pending.push({ written, options, home, dialect: this.dialect });
    }
  }

  /**
   * cd targets first, in text order, each from the folders its scope's cds and those of the scopes around it led to, then every
   * other word against all bases, so a word before a cd (a loop, a script) counts.
   */
  finish(): void {
    const reached = new Map<CdScope, Set<string>>();
    const basesOf = (scope: CdScope | undefined): string[] => (scope === undefined ? [this.cwd] : [...basesOf(scope.around), ...(reached.get(scope) ?? [])]);
    for (const { written, homes, dialect, builtin, scope } of this.cdTargets) {
      const from = [...new Set(basesOf(scope))];
      // each home is one reading of the same cd, so all are resolved from the folders before it
      const targets = this.withDialect(dialect, () => homes.flatMap((home) => this.cdTargetsOf(written, home, builtin, from)));
      for (const target of targets) {
        reached.set(scope, (reached.get(scope) ?? new Set()).add(target.path));
        if (!this.bases.includes(target.path)) {
          if (this.bases.length >= MAX_BASES || !this.counted()) {
            this.undecided = true;
            return;
          }
          // a cd into a credential folder (`cd ~/.damocles/ssh`) reaches it, whatever the words after it are
          this.add(this.index.classify(target.path));
          this.bases.push(target.path);
        }
        const spellings = this.baseSpellings.get(target.path) ?? new Set();
        this.baseSpellings.set(target.path, spellings.add(target.spelled));
        if (spellings.size > MAX_BASES) {
          this.undecided = true;
          return;
        }
      }
    }
    for (const { written, files, options, dialect } of this.unlessFiles) {
      if (!this.withDialect(dialect, () => files.every((file) => this.regularFile(file)))) this.pending.push({ written, options, home: this.home, dialect });
    }
    for (const { written, options, home, dialect } of this.pending) {
      if (this.undecided) return;
      this.writing = options.writes === true;
      this.withDialect(dialect, () => {
        const opener = this.openerOf(options);
        this.receiver = opener === undefined ? undefined : 'msys';
        this.resolveWord(written, options, home);
        // any command name may run a Windows program, which gets its argument converted whole, whose pieces `resolveArgument` reads
        if (opener === 'program' && options.piece !== true) {
          this.receiver = 'native';
          this.resolveWord(written, options, home);
        }
        this.receiver = undefined;
      });
      this.writing = false;
    }
    if (this.readsRepository && !this.repositoryOf()) return;
    for (const name of this.entryNames) {
      for (const folder of this.folders) {
        for (const form of this.index.forms(folder)) {
          if (!this.counted()) return;
          this.add(this.index.classify(path.join(form, name)));
        }
      }
    }
    // a relative word may be opened in a folder another word names (`tar -C ~/.damocles czf k.tgz ssh`); a listing's are no such words
    const reaching = [...this.folders, ...this.relativeFolders].filter((folder) => this.reaches(folder));
    let joined: Reach | undefined;
    for (const [written, { walks, reach }] of this.relatives) {
      // `.` and a `..` word are opened from the shell's folders (the bases), never another word's (`cp x ..`); a folder a command takes as its own (`tar -C`) is a path it walks
      if (written === '.' || written.split(/[\\/]/).includes('..')) continue;
      for (const folder of reaching) {
        for (const target of this.index.forms(folder).flatMap((form) => shellTargets(written, form))) {
          if (!this.resolveTarget(target, walks, reach)) return;
        }
      }
      if (reach !== undefined) joined = Math.max(joined ?? reach, reach) as Reach;
    }
    // a link below another folder a word names, which holds no control entry, may lead to one: the folder's links count whole; a destination's count as the copy writes there (`destinationWord`)
    if (joined !== undefined) {
      const judged = new Set(reaching);
      for (const folder of [...this.folders, ...this.relativeFolders]) if (!judged.has(folder) && this.destinationOnly.get(folder) !== true) this.follow(folder, joined);
    }
    this.followLinks();
  }

  /** Judges where the links each folder a walker that follows links reaches lead, through any chain of links (docs/link-index.md "The check"). */
  private followLinks(): void {
    const reads = this.links;
    if (reads === undefined || this.undecided || this.followed.size + this.possiblyFollowed.size === 0 || this.credentialFound()) return;
    // each covered folder by its exact canonical spelling, since one differing only in case may be another folder, and how far the walker reads there
    const covered = new Map<string, Reach>();
    const keyOf = (p: string): string => exactKey(p).replace(/\/$/, '');
    // whether a covered folder at or above `p` is read at every depth, at least as far as `reach`
    const reachedBelow = (p: string, reach: Reach): boolean => {
      for (let key = keyOf(p); ; key = key.slice(0, key.lastIndexOf('/'))) {
        const known = covered.get(key);
        if (known !== undefined && known !== ENTRIES && known >= reach) return true;
        if (!key.includes('/')) return false;
      }
    };
    const queue: { readonly folder: string; readonly reach: Reach }[] = [];
    const cover = (p: string, reach: Reach): void => {
      if (!this.index.isFolder(p)) return;
      const real = this.index.canonical(p);
      if (reachedBelow(real, Math.max(reach, NAMES) as Reach) || (covered.get(keyOf(real)) ?? -1) >= reach) return;
      covered.set(keyOf(real), reach);
      queue.push({ folder: real, reach });
    };
    // a folder read furthest first, so one read less far inside it adds nothing
    const seed = (followed: ReadonlyMap<string, Reach>): void => {
      for (const [folder, reach] of [...followed].sort(([, a], [, b]) => b - a)) cover(folder, reach);
    };
    const writtenInto = new Set([...this.writtenInto].filter((folder) => this.index.isFolder(folder)).map((folder) => keyOf(this.index.canonical(folder))));
    let resolved = 0;
    let at = 0;
    // walks the queue on; false where the check stops: it cannot tell, passes a bound, or `done` says nothing later is stricter
    const drain = (done: () => boolean): boolean => {
      for (; at < queue.length; at++) {
        const next = queue[at]!;
        const walks = next.reach === CONTENTS || writtenInto.has(keyOf(next.folder));
        const links = reads.linksBelow(next.folder, next.reach === ENTRIES);
        if (links === undefined) continue;
        if (links === null) {
          this.cannotTell(unreadLinks(next.folder));
          return false;
        }
        for (const found of links) {
          const link = reads.now(found, next.reach !== ENTRIES);
          if (link === undefined || link === null) continue;
          if (link.target === undefined) {
            this.cannotTell(unreadLinks(next.folder));
            return false;
          }
          // each link on the way to a place below a folder the walker reads at every depth lies below that folder too, unless its text climbs from where a link leads
          if (next.reach !== ENTRIES && !link.climbs && reachedBelow(link.target, next.reach)) continue;
          if (++resolved > MAX_RESOLVED_LINKS) {
            // a credential an unread part may name blocks the call already, with its own reason
            if (this.match?.class !== 'credential') this.undecided = true;
            return false;
          }
          if (!this.resolveTarget(link.path, walks) || done()) return false;
          // a walker that reads only what lies in the folder reads what its links name, never below it
          if (next.reach !== ENTRIES) cover(link.path, next.reach);
        }
      }
      return true;
    };
    // the folders a word names outright first, so a folder an unread part may also name is judged as certain
    seed(this.followed);
    if (!drain(() => this.credentialFound())) return;
    seed(this.possiblyFollowed);
    this.possibly(() => drain(() => this.match?.class === 'credential'));
  }

  /** Whether the strictest certain match so far is a credential, which nothing found later makes stricter. */
  private credentialFound(): boolean {
    return this.certain?.class === 'credential';
  }

  /**
   * The repository a command reads (`repository`): the one git discovers from each base, a folder holding `.git` (its work tree's
   * entries count) or a git directory itself (a bare one, whose objects may hold any credential, as may one named elsewhere).
   * git passes a `.git` folder that is no git directory and goes on upward, so such a folder ends the climb only where it is one
   * read no wider than git reads one (`gitDirectory`), and the highest folder holding `.git` on the way is judged.
   */
  private repositoryOf(): boolean {
    // a repository found from a folder the check cannot place may hold any credential, only possibly
    const unplaced = this.unknownFolder;
    let anywhere = this.unknownRepository || ['GIT_DIR', 'GIT_WORK_TREE'].some((name) => this.settingOf(name) !== undefined);
    // every climb's reads asked before any answer is used, so a run in waves climbs in one wave rather than one a folder
    let asked = this.checks;
    for (const base of this.bases) {
      for (let folder = base; asked++ < MAX_PATH_CHECKS; folder = path.dirname(folder)) {
        for (const name of ['.git', 'HEAD', 'objects', 'refs']) this.index.exists(path.join(folder, name));
        if (path.dirname(folder) === folder) break;
      }
    }
    for (const base of this.bases) {
      let workTree: string | undefined;
      for (let folder = base; ; folder = path.dirname(folder)) {
        if (!this.counted()) return false;
        const dotGit = path.join(folder, '.git');
        if (this.index.exists(dotGit)) {
          workTree = folder;
          // a `.git` file names its git directory, and git stops there whatever it names
          if (this.index.isFile(dotGit) || this.gitDirectory(dotGit)) break;
        } else if (['HEAD', 'objects', 'refs'].every((name) => this.index.exists(path.join(folder, name)))) {
          // read wider than git does, since a bare repository's objects may hold any credential
          anywhere = true;
          break;
        }
        if (path.dirname(folder) === folder) break;
      }
      if (workTree !== undefined) {
        this.ancestorOf(workTree);
        if (this.followsRepository) this.follow(workTree, CONTENTS);
      }
    }
    const credentials = (): void => {
      for (const entry of this.entries) if (entry.class === 'credential') this.add(matchOfEntry(entry));
    };
    if (anywhere) credentials();
    else if (unplaced) this.possibly(credentials);
    return true;
  }

  /** Whether git takes `folder` as a git directory, read no wider than git 2.43 and 2.56 take one: `refs` and `objects` folders and a `GIT_HEAD`. */
  private gitDirectory(folder: string): boolean {
    if (!['refs', 'objects'].every((name) => this.index.isFolder(path.join(folder, name)))) return false;
    const head = this.index.text(path.join(folder, 'HEAD'));
    return head !== null && GIT_HEAD.test(head);
  }

  /** Whether `written` names a regular file, through its links, from every folder the shell may be in. */
  private regularFile(written: string): boolean {
    if (this.unknownFolder) return false;
    return this.expansions(written, this.home).every((expanded) => {
      if (this.unexpanded.test(expanded)) return false;
      const targets = (isAbsoluteSpelling(expanded) ? this.absoluteBases(expanded) : this.bases).flatMap((base) => this.targetsOf(expanded, base));
      return targets.every((target) => this.counted() && this.index.isFile(target));
    });
  }

  /** Adds `target`'s class, and with `walks` that of every entry below it, each read once per call; false past the bound. `reach`: and where the links there lead (`followLinks`). */
  private resolveTarget(target: string, walks: boolean, reach?: Reach): boolean {
    if (reach !== undefined) this.follow(target, reach);
    let match = this.classified.get(target);
    if (!this.classified.has(target)) {
      if (!this.counted()) return false;
      match = this.index.classify(target);
      this.classified.set(target, match);
    }
    this.add(match);
    if (walks && !this.walked.has(target)) {
      this.walked.add(target);
      this.ancestorOf(target);
    }
    return true;
  }

  /** `folder` is reached by a walker that follows links, which reads as far as `reach` there (`followLinks`). */
  private follow(folder: string, reach: Reach): void {
    const into = this.possible ? this.possiblyFollowed : this.followed;
    if (!into.has(folder) && this.followed.size + this.possiblyFollowed.size >= MAX_PATH_CHECKS) {
      this.undecided = true;
      return;
    }
    into.set(folder, Math.max(reach, into.get(folder) ?? ENTRIES) as Reach);
  }

  /** The folders a cd target may lead to from the folders `bases`; none for a target the check cannot spell out. `builtin`: the shell's own cd. */
  private cdTargetsOf(written: string, home: string, builtin: boolean, bases: readonly string[]): ShellFolder[] {
    const targets: ShellFolder[] = [];
    for (const expanded of this.expansions(written, home).flatMap((text) => this.pathForms(text))) {
      const plain = unmarked(expanded);
      const unexpanded = this.unexpanded.exec(plain);
      if (unexpanded !== null) {
        this.unknownPart(plain, unexpanded.index);
        if (plain.startsWith(INHERITED_OLDPWD)) this.inheritedFolder = true;
        this.unknownFolder = true;
        // only a drive or share written before it keeps the part on one drive: `..` climbs out of Git Bash's `/c` to `/d`
        if (!DRIVE_FIXED.test(plain.slice(0, unexpanded.index))) this.unknownDrive = true;
        continue;
      }
      // a pattern leads into each control folder it matches, and into folders the check cannot list; cmd's cd into the first match
      const windows = this.dialect === 'cmd';
      const glob = (windows ? WINDOWS_WILDCARD : GLOB_CHARS).exec(expanded);
      if (glob !== null) {
        this.unknownFolder = true;
        targets.push(...this.globMatches(expanded, glob.index, undefined, false, windows).map(({ folder }) => ({ path: folder })));
        continue;
      }
      // bash and pwsh look a target that does not start with `.` up in each CDPATH folder too
      const searched = isAbsoluteSpelling(expanded) || /^\.\.?(?:[\\/]|$)/.test(expanded) ? [] : this.cdPath(builtin);
      const from = isAbsoluteSpelling(expanded) ? this.absoluteBases(expanded) : [...bases, ...searched];
      // a folder on a drive the check cannot name is no base, though the cd into it may reach a credential folder
      this.possibly(() => {
        const drives = this.runtimeCd(plain, builtin) ? [] : this.unknownDrives(plain);
        for (const drive of drives) for (const target of this.placements(`${drive}${expanded}`, this.cwd, true)) this.add(this.index.classify(target.path));
      });
      // `cd -P`, and a plain cd whose folder as written is missing, take the folder `..` leads to through links
      for (const target of from.flatMap((base) => this.placements(expanded, base, true, builtin))) {
        targets.push(...this.index.forms(target.path).map((form) => (form === target.path ? target : { path: form })));
      }
    }
    return targets;
  }

  /** `expanded`, and a PowerShell word off Windows also with each `\` a `/`, as pwsh's FileSystem provider opens it, while a native program it runs keeps a `\` in a name. */
  private pathForms(expanded: string): string[] {
    if (this.dialect !== 'powershell' || process.platform === 'win32' || !expanded.includes('\\')) return [expanded];
    return [expanded, expanded.replace(/\\/g, (slash, at: number) => (expanded[at - 1] === ESCAPED ? slash : '/'))];
  }

  private resolveWord(written: string, options: WordOptions, home: string): void {
    const expansions = (options.literal === true ? [this.spelling(written)] : this.expansions(written, home)).flatMap((expanded) => this.pathForms(expanded));
    const unresolved = options.glob === true || (options.literal !== true && expansions.some((expanded) => this.unexpanded.test(expanded)));
    const text = unmarked(written);
    // a word not resolved names a project-level control file by its text, which its prompt then shows
    if (unresolved) this.add(this.index.nameInText(text, options.shown ?? text));
    for (const expanded of expansions) {
      if (this.undecided) return;
      if (this.receiver === 'native') this.resolveArgument(expanded, options);
      else this.resolveExpanded(expanded, options);
    }
    // a file: URL's decoded path spells what its encoding hides from the word's text
    for (const expanded of expansions) for (const decoded of fileUrlPaths(toolPathText(unmarked(expanded))) ?? []) this.byTail(decoded, { free: options.text === true });
    // a command's relative path resolved against every folder it may be opened in is placed; its text names nothing more
    if (!options.text && !unresolved && !expansions.some(isAbsoluteSpelling) && !this.unknownFolder) return;
    // after the resolved paths, so a prompt names the file they resolve to
    this.byTail(text, { free: options.text === true });
  }

  private resolveExpanded(expanded: string, options: WordOptions): void {
    const plain = unmarked(expanded);
    // Git Bash's runtime places a word rooted without a drive through its namespace, on no drive of its folder's
    const drives = this.receiver === 'msys' ? [] : this.unknownDrives(plain);
    if (drives.length > 0) this.possibly(() => drives.forEach((drive) => this.resolveExpanded(`${drive}${expanded}`, options)));
    const unexpanded = options.literal === true ? null : this.unexpanded.exec(plain);
    if (unexpanded !== null) {
      this.unknownPart(plain, unexpanded.index, options);
      return;
    }
    // a word that is no pattern is its own text, `*` or `{` included
    const glob = options.glob ? (options.windows === true || this.dialect === 'cmd' ? WINDOWS_WILDCARD : GLOB_CHARS).exec(expanded) : null;
    if (glob !== null) {
      this.globbed(expanded, glob.index, options);
      return;
    }
    const entryName = this.namesEntry(expanded);
    // a name alone opens a file in each folder the shell may be in, except where it is a name (`bareIsName`) or prose (free text that is no code)
    const bare = !PATH_LIKE.test(expanded) && !entryName && !SHORT_NAME.test(expanded);
    if (bare && (options.bareIsName === true || (options.text === true && options.code !== true))) return;
    const absolute = isAbsoluteSpelling(expanded);
    const targets = (absolute ? this.absoluteBases(expanded) : this.basesFor(expanded)).flatMap((base) => this.targetsOf(expanded, base));
    if (!absolute && this.inheritedFolder && options.ancestors) {
      this.possibly(() => {
        for (const entry of this.entries) if (entry.class === 'credential') this.add(matchOfEntry(entry));
      });
    }
    const walks = options.ancestors === true;
    const reach: Reach | undefined = options.follows !== true ? undefined : walks ? CONTENTS : options.flat === true ? ENTRIES : NAMES;
    const inBases = absolute ? [] : this.bases.flatMap((base) => this.targetsOf(expanded, base));
    // a link below a base that holds no control entry may still lead to one
    if (reach !== undefined) for (const target of this.walkedTargets(inBases, reach)) this.follow(target, reach);
    // a copy writes names the check cannot spell out in the folder (below it, for a folder it cannot spell out), into the folder a link of such a name leads to
    if ((reach === ENTRIES || reach === NAMES) && options.destination === true) for (const target of [...targets, ...inBases]) this.writtenInto.add(target);
    for (const target of walks || reach !== undefined ? this.walkedTargets(targets, reach) : targets) if (!this.resolveTarget(target, walks, reach)) return;
    const named = (folder: string): void => {
      this.destinationOnly.set(folder, (this.destinationOnly.get(folder) ?? true) && options.destination === true);
    };
    // a folder a later word may be opened in (`git -C`, `tar -C`); a listing opens nothing there
    if (absolute) {
      if (options.lists !== true) {
        for (const target of targets) {
          this.folders.add(target);
          named(target);
        }
      }
    } else {
      if (options.text !== true && options.lists !== true) {
        for (const target of targets) {
          this.relativeFolders.add(target);
          named(target);
        }
        const known = this.relatives.get(expanded);
        const reaches = known?.reach === undefined ? reach : reach === undefined ? known.reach : (Math.max(known.reach, reach) as Reach);
        this.relatives.set(expanded, { walks: known?.walks === true || walks, reach: reaches });
      }
      if (entryName) this.entryNames.add(expanded);
      // a bare name matched by suffix alone would be any command's word (`npm run server`)
      if (this.unknownFolder && !bare) this.possibly(() => this.bySuffix(expanded));
    }
  }

  /** After a cd the check cannot follow: an entry whose path ends in the word, or a control folder ending in its leading folders. */
  private bySuffix(relative: string): void {
    const written = comparable(relative).split('/');
    const segments = written.filter((segment) => segment !== '' && segment !== '.' && segment !== '..');
    // a word that climbs may leave an excepted folder it names
    const climbs = written.includes('..');
    for (const entry of this.entries) {
      const spelled = comparable(entry.path);
      for (let k = segments.length; k >= 1; k--) {
        if ((k === segments.length || (entry.extent === 'folder' && (climbs || !excepted(entry, segments.slice(k).join('/'), { text: true })))) && spelled.endsWith(`/${segments.slice(0, k).join('/')}`)) {
          this.add(matchOfEntry(entry));
          break;
        }
      }
    }
  }

  private counted(): boolean {
    if (++this.checks <= MAX_PATH_CHECKS) return true;
    this.undecided = true;
    return false;
  }

  /** Only names with an extension count: a control folder's name (`git`, `npm`) is also a command's. */
  private namesEntry(word: string): boolean {
    const name = comparable(path.basename(word));
    return name.includes('.') && this.entryFileNames.has(name);
  }

  /** The folders of CDPATH, as the command assigns it and as the environment gives it, which a cd before the assignment reads; home spellings expanded. `builtin`: the shell's own cd. */
  private cdPath(builtin: boolean): ShellFolder[] {
    const values = [this.assigned.get('CDPATH'), this.variable('CDPATH')].filter((value) => value !== undefined);
    // `:` separates entries in bash, `;` on Windows; a lone letter before `:` is a drive
    const parts = values.flatMap((value) => [...value.split(/[:;]/), '']);
    const folders: string[] = [];
    for (let k = 0; k < parts.length; k++) {
      const part = parts[k]!;
      if (/^[A-Za-z]$/.test(part) && k + 1 < parts.length && /^[\\/]/.test(parts[k + 1]!)) folders.push(`${part}:${parts[++k]}`);
      else if (part !== '') folders.push(part);
    }
    return folders.flatMap((folder) => this.expansions(folder, this.home)).flatMap((folder) => (isAbsoluteSpelling(folder) ? this.absoluteBases(folder) : [this.cwd]).flatMap((base) => this.placements(folder, base, true, builtin)));
  }

  /**
   * The texts `token` may expand to, `~` and `$HOME` as `home`: each choice `expand` leaves, then a reference to the shell's own
   * folder as each folder the scan holds, spelled as the shell spells it, the rest as `expand` reads it.
   */
  private expansions(token: string, home: string): string[] {
    const choices: string[][] = [];
    let variants = [this.expand(token, home, choices)];
    for (const [k, values] of choices.entries()) {
      variants = variants.flatMap((variant) => substituted(variant, `${CHOICE}${k}${CHOICE}`, values));
      if (variants.length > MAX_BASES) {
        this.undecided = true;
        return [];
      }
    }
    const msys = this.msys;
    const bases = msys === undefined ? this.bases : [...new Set(this.bases.flatMap((base) => this.spellingsOf(base, msys)))];
    // bash keeps an OLDPWD it inherits until a cd sets it, a folder no base holds, so that one is never read
    const kinds = [[SHELL_FOLDER, bases], [PREVIOUS_FOLDER, [...bases, ...(this.variable('OLDPWD') === undefined ? [] : [INHERITED_OLDPWD])]]] as const;
    for (const [mark, values] of kinds) {
      if (!variants.some((variant) => variant.includes(mark))) continue;
      variants = variants.flatMap((variant) => substituted(variant, mark, values));
      if (variants.length > MAX_BASES) {
        this.undecided = true;
        return [];
      }
    }
    return variants;
  }

  /**
   * The environment the shell tools start with is this process's, so its variables expand here, except those the shell sets
   * itself: its folders (`$PWD`, `~+`, `$OLDPWD`, `~-`, `~N`) become marks `expansions` reads, and the rest stay unexpanded.
   * `~`, `$HOME` and every other inherited `$NAME` read as the shell gives them (`bashValue`), `USERPROFILE` as `home`. A variable
   * the text may set, a PowerShell `$env:NAME` included, is each value it may hold (`choicesOf`, `$()` for one no literal gives), as a CHOICE mark
   * where more than one, which `choices` gets; cmd's `%NAME%` is `cmdVariable`'s. A HOME or USERPROFILE the text may set gives
   * its `$` uses, and bash's `~` HOME's, each value it may hold and the real home.
   */
  private expand(token: string, home: string, choices: string[][]): string {
    // cmd expanded its words before its commands got them, and reads `~` and `$` as text
    if (this.dialect === 'cmd') return token;
    const homeSet = this.changes('HOME');
    const profileSet = this.changes('USERPROFILE');
    const shellHome = this.bashValue('HOME', home)!;
    let text = this.spelling(token);
    text = text.replace(/^~(?=$|[\\/])/, homeSet && this.dialect === 'bash' ? '${HOME}' : shellHome);
    text = text.replace(homeSet ? /%HOME%/gi : /\$\{(?:env:)?HOME\}|\$(?:env:)?HOME(?!\w)|%HOME%/gi, shellHome);
    text = text.replace(profileSet ? /%USERPROFILE%|%HOMEDRIVE%%HOMEPATH%/gi : /\$\{(?:env:)?USERPROFILE\}|\$(?:env:)?USERPROFILE(?!\w)|%USERPROFILE%|%HOMEDRIVE%%HOMEPATH%/gi, home);
    text = text.replace(/\$\{(?:env:)?([A-Za-z_]\w*)\}|\$(?:env:)?([A-Za-z_]\w*)|%([A-Za-z_][\w()]*)%/gi, (whole, braced?: string, plain?: string, percent?: string) => {
      const name = braced ?? plain ?? percent ?? '';
      const environment = percent !== undefined || /env:/i.test(whole);
      const own = this.dialect === 'powershell' ? name.toUpperCase() : name;
      const spelled = environment && process.platform === 'win32' ? name.toUpperCase() : own;
      const homeName = spelled === 'HOME' || spelled === 'USERPROFILE';
      const inherited = (): string => {
        if (spelled === 'HOME') return shellHome;
        if (spelled === 'USERPROFILE') return home;
        if (!environment && (own === 'PWD' || own === 'DIRSTACK')) return SHELL_FOLDER;
        if (!environment && own === 'OLDPWD') return PREVIOUS_FOLDER;
        if (SHELL_SET_VARIABLE.test(own) || BASH_UNREAD.test(own)) return whole;
        const value = this.variable(name);
        if (value === undefined) return whole;
        return environment ? value : (this.bashValue(own, value) ?? whole);
      };
      const key = percent !== undefined ? undefined : environment ? this.environmentKey(name) : name;
      if (key === undefined || (!this.values.has(key) && !this.computed.has(key))) return inherited();
      // a value written with expansions is computed here, since reading it would expand it again
      const values = [...new Set([...this.choicesOf(key, inherited(), () => undefined, '$()'), ...(homeName ? [inherited()] : [])])];
      if (values.length === 1) return values[0]!;
      choices.push(values);
      return `${CHOICE}${choices.length - 1}${CHOICE}`;
    });
    return text;
  }

  /** Whether the command may set `name`, on Windows in any case. */
  private changes(name: string): boolean {
    if (this.values.size === 0 && this.computed.size === 0) return false;
    const upper = name.toUpperCase();
    return [...this.values.keys(), ...this.computed].some((key) => key === name || (process.platform === 'win32' && key.toUpperCase() === upper));
  }

  private variable(name: string): string | undefined {
    if (!this.environment.has(name)) this.environment.set(name, environmentValue(this.inheritedEnvironment, name));
    return this.environment.get(name);
  }

  /**
   * With a literal folder before the unknown part, every entry at or below it; with none, every entry ending in the literal
   * suffix, whose first segment ends an entry's segment where no separator follows the unknown part (`$(x)nt/auth.json`).
   * An unbounded word may be any project-level control file below its literal folder too, and any link below that folder (for
   * a walker that follows links, below each base where it has none) may be on its path (`linksNamed`).
   */
  private unknownPart(expanded: string, at: number, options: WordOptions = {}): void {
    this.possibly(() => this.unknownReach(expanded, at, options));
  }

  /** Runs `add`s of what a folder or part the check cannot read may name, which leave `certain` alone. */
  private possibly(run: () => void): void {
    const saved = this.possible;
    this.possible = true;
    try {
      run();
    } finally {
      this.possible = saved;
    }
  }

  private unknownReach(expanded: string, at: number, options: WordOptions): void {
    const { unbounded = false, shown = expanded, ancestors = false } = options;
    const prefix = expanded.slice(0, at);
    const cut = Math.max(prefix.lastIndexOf('/'), prefix.lastIndexOf('\\'));
    if (unbounded) for (const { entry } of this.index.projectNames()) this.add(matchOfEntry(entry, shown, true));
    // a command may walk below the folder an inherited OLDPWD names, which the scan never reads, so it may reach any credential
    if (ancestors && expanded.startsWith(INHERITED_OLDPWD)) {
      for (const entry of this.entries) if (entry.class === 'credential') this.add(matchOfEntry(entry));
    }
    if (cut >= 0 || /^~/.test(prefix)) {
      const folder = cut >= 0 ? prefix.slice(0, cut + 1) : prefix;
      if (!this.counted()) return;
      for (const base of isAbsoluteSpelling(folder) ? this.absoluteBases(folder) : this.basesFor(folder)) for (const target of this.walkedTargets(this.targetsOf(folder, base))) this.atOrBelow(target);
      this.linksNamed(folder, undefined, options);
      return;
    }
    // a file a command that may write makes under a computed name lands in the folder the shell stands in
    if (this.mayWrite || options.writes === true || options.destination === true) for (const base of this.bases) this.add(this.index.classify(base));
    if (options.follows === true) this.linksNamed('.', undefined, options);
    const rest = expanded.slice(lastUnknownEnd(expanded));
    const suffix = comparable(rest.replace(/^[\\/]+/, ''));
    if (suffix === '') return;
    const glued = !/^[\\/]/.test(rest);
    // a credential folder whose trailing names the suffix's leading ones are holds what the word names (`$(x)/ssh/id_ed25519`)
    const leading = suffix.split('/').filter((part) => part !== '');
    for (const entry of this.entries) {
      if (entry.class !== 'credential' || entry.extent !== 'folder') continue;
      const segments = comparable(entry.path).split('/');
      for (let n = Math.min(leading.length, segments.length - 1); n >= 1; n--) {
        const tail = segments.slice(segments.length - n);
        // a first name glued to the computed part may end a folder's name only where a whole name follows it
        if (leading.slice(0, n).every((part, k) => (k === 0 && glued && n > 1 ? tail[0]!.endsWith(part) : tail[k] === part))) {
          this.add(matchOfEntry(entry));
          break;
        }
      }
    }
    // a name with no `.` may be any command's word, unless it is a credential file's whole name (`Local State`)
    const last = suffix.split('/').at(-1)!;
    if (!suffix.includes('.') && !this.entries.some((entry) => entry.class === 'credential' && entry.extent !== 'folder' && comparable(path.basename(entry.path)) === last)) return;
    const [first, ...after] = suffix.split('/');
    for (const entry of this.entries) {
      const segments = comparable(entry.path).split('/');
      const at = segments.length - after.length - 1;
      if (at < 1 || segments.slice(at + 1).join('/') !== after.join('/')) continue;
      if (glued ? segments[at]!.endsWith(first!) : segments[at] === first) this.add(matchOfEntry(entry));
    }
  }

  /** Every control entry at or below `folder`. */
  private atOrBelow(folder: string): void {
    this.add(this.index.classify(folder));
    for (const below of this.index.below(folder)) this.add(matchOfEntry(below.entry));
  }

  /** A folder above a credential reaches it at any depth; one above a state or authority file, unless reached through the session folder. */
  private ancestorOf(target: string): void {
    // in each form a program may open it (`proj\...` opens `proj` on win32), as `below` reads it
    const folders = this.index.forms(target).map((form) => streamless(comparable(this.index.canonical(form))));
    const throughWork = [...this.workFolders].filter((work) => folders.some((folder) => atOrBelowKey(work, folder)));
    for (const below of this.index.below(target)) {
      if (below.entry.class !== 'credential') {
        // the session folder's own files are named by their own words, so `git add .` and a write to `..` run
        const entry = comparable(this.index.canonical(below.entry.path));
        if (throughWork.some((work) => atOrBelowKey(entry, work))) continue;
      }
      this.add(matchOfEntry(below.entry, target));
    }
  }

  /**
   * A pattern names the control entries below its literal folder whose path it matches, as the shell expands it. A command that
   * reads nothing below a folder it names (`WordOptions.shallow`) reads none deeper than the pattern.
   */
  private globbed(expanded: string, at: number, options: WordOptions): void {
    const { cover, shallow, provider, windows } = options;
    const lookup = windows === true || this.dialect === 'cmd';
    for (const { entry, deeper } of this.globMatches(expanded, at, cover, provider, lookup)) {
      if (shallow === true && deeper) continue;
      this.add(matchOfEntry(entry));
    }
    // the links the pattern may match, as bash matches it; any below its literal folder for another reading
    const cut = lastSeparator(expanded.slice(0, at));
    const parts = bashPattern(cut >= 0 ? expanded.slice(cut + 1) : expanded).split('/').filter((part) => part !== '');
    const bashOnly = this.dialect === 'bash' && !lookup && cover === undefined && !parts.includes('**');
    const matchers = bashOnly ? parts.map((part) => bashGlob(part, { dot: false, nocase: CASELESS, locale: 'any' })) : undefined;
    this.linksNamed(cut >= 0 ? unmarked(expanded.slice(0, cut + 1)) : '.', matchers, options);
  }

  /**
   * The links below `folder` (in every base where relative) a word may name or pass through, judged as the paths it names: those
   * whose leading names `matchers` match (a pattern's parts after the folder), or every one (a computed part, `matchers`
   * undefined). A walker that follows links (`WordOptions.follows`) also reaches those below what it names, and where they lead.
   * A link whose text stays below `folder` leads where the word's reading of the folder reaches already.
   */
  private linksNamed(folder: string, matchers: ReadonlyArray<(segment: string) => boolean> | undefined, options: WordOptions): void {
    if (this.links === undefined || options.cd === true || options.text === true) return;
    const walks = options.ancestors === true;
    const reach: Reach | undefined = options.follows !== true ? undefined : walks ? CONTENTS : options.flat === true ? ENTRIES : NAMES;
    for (const target of (isAbsoluteSpelling(folder) ? this.absoluteBases(folder) : this.bases).flatMap((base) => this.targetsOf(folder, base))) {
      if (!this.index.isFolder(target)) continue;
      const real = this.index.canonical(target);
      // how many of a link's names lie past the word's last name (-1 for a computed part), undefined where the word cannot reach it
      const past = (found: IndexedLink): number | undefined => {
        if (matchers === undefined) return -1;
        const segments = path.relative(real, found.path).split(path.sep);
        // a link before the word's last name is on its path, so what lies below where it leads may be named
        const beyond = segments.length - matchers.length;
        if (!matchers.every((match, k) => k >= segments.length || match(segments[k]!))) return undefined;
        if (beyond > 0 && (reach === undefined || (reach === ENTRIES && beyond > 1))) return undefined;
        return beyond;
      };
      const links = this.links.linksBelow(real, false, (found) => reach !== undefined && past(found) !== undefined);
      if (links === undefined) continue;
      if (links === null) {
        this.cannotTell(unreadLinks(real));
        return;
      }
      // exact, as a folder differing only in case may be another one
      const realKey = exactKey(real);
      for (const found of links) {
        const beyond = past(found);
        if (beyond === undefined) continue;
        // only a link the word may reach is read again
        const link = this.links.now(found, reach !== undefined);
        if (link === undefined || link === null) continue;
        if (link.target === undefined) {
          this.cannotTell(unreadLinks(real));
          return;
        }
        if (!link.climbs && atOrBelowKey(exactKey(link.target), realKey)) continue;
        if (!this.resolveTarget(link.path, walks || beyond < 0, reach)) return;
      }
    }
  }

  /**
   * The pattern as bash reads it, and a PowerShell word also as PowerShell's FileSystem provider reads it (`psReading`), since a
   * native program may get it from either; a cmdlet's path (`provider`) only as the provider reads it. bash's `*` skips dotfiles
   * without dotglob; a PowerShell word's bash reading, as a `cover` that says so, does not, and a cover's words need not exist.
   * `windows`: only as Windows' lookup reads it (`windowsReading`). `deeper`: the entry lies below the pattern's depth.
   */
  private globMatches(expanded: string, at: number, cover?: WordOptions['cover'], provider = false, windows = false): { entry: ControlEntry; folder: string; deeper: boolean }[] {
    const cut = lastSeparator(expanded.slice(0, at));
    const parts = bashPattern(cut >= 0 ? expanded.slice(cut + 1) : expanded).split('/').filter((part) => part !== '');
    // bash may run in any locale; its globbing matches case, the file system a literal name in either
    const options: BashGlobOptions = { dot: cover?.dot === true || this.dialect === 'powershell', nocase: CASELESS, locale: 'any' };
    const ps = this.dialect === 'powershell' && !windows ? psReading(unmarked(expanded)) : undefined;
    const lookup = windows ? windowsReading(unmarked(expanded)) : undefined;
    const readings: GlobReading[] = windows || (provider && ps !== undefined) ? [] : [{ literal: cut >= 0 ? unmarked(expanded.slice(0, cut + 1)) : '.', parts, matchers: parts.map((part) => bashGlob(part, options)) }];
    if (ps !== undefined) readings.push(ps);
    if (lookup !== undefined) readings.push(lookup);
    const found: { entry: ControlEntry; folder: string; deeper: boolean }[] = [];
    for (const reading of readings) {
      const { literal, parts, matchers } = reading;
      // Windows' lookup matches one name per part, `**` as `*`
      const deep = reading !== lookup && parts.includes('**');
      const at = (root: string, segments: readonly string[]): { folder: string; deeper: boolean } =>
        deep ? { folder: root, deeper: false } : { folder: path.join(root, ...segments.slice(0, parts.length)), deeper: segments.length > parts.length };
      for (const base of isAbsoluteSpelling(literal) ? this.absoluteBases(literal) : cover !== undefined ? this.bases : this.basesFor(literal)) {
        for (const root of this.targetsOf(literal, base).flatMap((target) => this.index.forms(target))) {
          if (!this.counted()) return found;
          this.add(this.index.classify(root));
          for (const below of this.index.below(root)) {
            const segments = below.relative.split(path.sep);
            if (deep || patternReaches(segments, matchers, below.entry.extent)) found.push({ entry: below.entry, ...at(root, segments) });
          }
          // a pattern expands only to names that exist, so a project-level name it may match counts where its first folder or file does
          for (const { entry } of this.index.projectNames()) {
            const segments = entry.path.split(path.sep);
            if (!deep && !patternReaches(segments, matchers, entry.extent)) continue;
            if (cover === undefined && !this.index.exists(path.join(root, segments[0]!))) continue;
            found.push({ entry: { ...entry, path: path.join(root, entry.path) }, ...at(root, segments) });
          }
        }
      }
    }
    return found;
  }

  /** A base with no control entry at or below it (or above it by the word's `..` climbs) cannot lead the word to one. */
  private basesFor(word: string): string[] {
    // a project-level control file's path in the word matches below any folder (`.claude/settings.json`, `.pi`), as may an 8.3 name
    if (this.index.startsName(word) || SHORT_NAME.test(word)) return this.bases;
    // a file: URL's path may be absolute, and its climbs encoded
    if (fileUrlPaths(toolPathText(word)) !== undefined) return this.bases;
    // on POSIX and in Git Bash a `..` leaves the folder a link before it leads to, which may be anywhere
    if ((process.platform !== 'win32' || this.msys !== undefined) && word.split('/').includes('..')) return this.bases;
    const climbs = word.split(/[\\/]/).filter((segment) => segment === '..').length;
    const msys = this.msys;
    return this.bases.filter((base) => {
      // in Git Bash a mount or the cygdrive folder below the base's spelling may place the word anywhere (`cd /; cat c/x`)
      if (msys !== undefined && this.targetsOf(word, base).some((target) => this.reaches(target))) return true;
      for (let level = 0, folder = base; level <= climbs; level++, folder = path.dirname(folder)) {
        if (this.reaches(folder)) return true;
      }
      return false;
    });
  }

  /** Whether `folder` is or holds a control entry, read once per folder. */
  private reaches(folder: string): boolean {
    let known = this.reach.get(folder);
    if (known === undefined) {
      known = this.index.classify(folder) !== undefined || this.index.below(folder).length > 0;
      this.reach.set(folder, known);
    }
    return known;
  }

  /** A control path below the home spelled out in a word; `free`: a piece of free text (`WordOptions.text`). */
  private byTail(written: string, { loose = false, free = false }: { loose?: boolean; free?: boolean } = {}): void {
    const text = comparable(written);
    for (const { tail, entry } of this.tails) {
      let at = text.indexOf(tail);
      while (at >= 0) {
        const before = text.slice(0, at);
        const after = text[at + tail.length];
        const bounded = after === undefined || after === '/' || entry.extent === 'siblings';
        // a tail spelled from the shell's own folder is the home's only where that folder may be the home: a base, or free text's any folder
        const relative = before === '' || SHELL_FOLDER_PREFIX.test(before);
        // an authority tail after a plain folder name is another folder's file of that name; a credential's or state's is never left to chance
        const anchored = relative
          ? free || this.homeIsBase()
          : before.endsWith('/') && (loose || entry.class !== 'authority' || !/(?:^|\/)[\w .-]+\/$/.test(before)) && (tail.includes('/') || this.endsInHomeName(before));
        if (bounded && anchored && !excepted(entry, text.slice(at + tail.length), { text: true })) {
          this.add(matchOfEntry(entry));
          break;
        }
        at = text.indexOf(tail, at + 1);
      }
    }
  }

  /** Whether comparable `before` ends in the home's folder name, which alone tells a file directly in the home from another folder's file of that name (`~/.npmrc`). */
  private endsInHomeName(before: string): boolean {
    const names = new Set([this.home, this.index.canonical(this.home)].map((home) => comparable(path.basename(home))));
    return [...names].some((name) => before === `${name}/` || before.endsWith(`/${name}/`));
  }

  /** Whether a folder a word is resolved in may be the home. */
  private homeIsBase(): boolean {
    const home = comparable(this.index.canonical(this.home));
    return this.bases.some((base) => comparable(this.index.canonical(base)) === home);
  }

  /** Every control path spelled out below the home in a file tool's path; `loose`: an authority tail after a plain folder too. */
  spelledTails(text: string, loose: boolean): void {
    this.byTail(text, { loose });
  }

  /** Every control path spelled out below the home in free text, read with no file system call; a file: URL in it decoded. */
  freeText(text: string): void {
    this.byTail(text, { free: true });
    for (const piece of text.split(SEPARATORS)) for (const decoded of fileUrlPaths(piece) ?? []) this.byTail(decoded, { free: true });
  }

  /**
   * An unparsable command that names the top folder of a control path below the home gets that folder's strictest class. A
   * project-level control file counts only as a path its text spells out, which `pieces` reads.
   */
  names(command: string): void {
    const text = comparable(command);
    for (const { tail, entry } of this.tails) {
      const first = tail.split('/')[0]!;
      const name = first.startsWith('.') ? first : tail;
      let at = text.indexOf(name);
      while (at >= 0) {
        if (!(at > 0 && /[\w.-]/.test(text[at - 1]!)) && !/[\w.-]/.test(text[at + name.length] ?? '')) {
          this.add(matchOfEntry(entry));
          break;
        }
        at = text.indexOf(name, at + 1);
      }
    }
  }

  private add(match: ControlMatch | undefined): void {
    this.match = stricterMatch(this.match, match);
    if (!this.possible) this.certain = stricterMatch(this.certain, match);
    if (this.writing) this.written = stricterMatch(this.written, match);
  }
}

/** A path as the file system reads it: PowerShell's provider prefix dropped, and `/proc/cygdrive` and `/proc/self/root` as the roots they lead to. */
function pathSpelling(text: string): string {
  return text.replace(PROVIDER_PREFIX, '').replace(PROC_ROOT, '/');
}

/** The value of a variable of `environment`, looked up as Windows does (any case) on win32. */
function environmentValue(environment: Readonly<Record<string, string | undefined>>, name: string): string | undefined {
  const key = envSpellings(environment, name, process.platform)[0];
  const value = key === undefined ? undefined : environment[key];
  return value === '' ? undefined : value;
}

/** `text` with each `mark` replaced by each of `values`, every choice for every mark. */
function substituted(text: string, mark: string, values: readonly string[]): string[] {
  const [head = '', ...rest] = text.split(mark);
  let found = [head];
  for (const part of rest) found = found.flatMap((prefix) => values.map((value) => `${prefix}${value}${part}`));
  return found;
}

/** A folder the shell may be in, and in Git Bash the spelling bash gives it there (`$PWD`); none where its runtime spells `path` through its mounts. */
interface ShellFolder {
  readonly path: string;
  readonly spelled?: string;
}

// A path rooted without a drive or share, which Win32 opens on the drive of the folder the program runs in.
const DRIVELESS_ROOT = /^[\\/](?![\\/])/;
// A drive or a share's root, which a folder below it cannot leave.
const DRIVE_FIXED = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+[\\/])/;

/**
 * A shell word against folder `base`, the folder its program runs in, as programs open it: a path relative to `base`; on win32
 * a word rooted without a drive on `base`'s drive, and a `/cygdrive/c/x` or `/mnt/c/x` one also on drive C:, as Cygwin's
 * programs and WSL place it, and with `letterDrive` a `/c/x` one, as Git Bash's do; any other on win32 also as the file tools
 * resolve it (a leading `@` dropped), while elsewhere the kernel reads no `@` or `file:` URL so; a file: URL as curl, urllib and
 * Node read it (`fileUrlPaths`); and the path after the word's first `@`, which curl sends (`-d@file`, `--data-urlencode name@file`).
 * Elsewhere than win32 a reading holding `..` keeps it, for the classifier to walk through the links before it
 * (`ControlIndex.forms`).
 */
function shellTargets(word: string, base: string, letterDrive = true): string[] {
  const targets = [openedFrom(base, word)];
  const text = toolPathText(word);
  const driveless = process.platform === 'win32' && DRIVELESS_ROOT.test(word);
  // `/c/x` names drive C: only to an msys2 runtime whose cygdrive prefix is `/`, never to a program given it as written
  if (driveless && (letterDrive || !/^\/[A-Za-z](?:\/|$)/.test(word))) targets.push(...posixDrivePath(word));
  // pi's tools hand only this text to Node's URL parser, which may refuse it; the decoding below reads it wider
  if (process.platform === 'win32' && !driveless && !TOOL_FILE_URL.test(text)) targets.push(resolveToCwd(word, base));
  for (const decoded of fileUrlPaths(text) ?? []) targets.push(openedFrom(base, decoded));
  const sent = /^[^@]*@(.+)$/.exec(word)?.[1];
  if (sent !== undefined) targets.push(openedFrom(base, sent));
  return [...new Set(targets)];
}

/** A `/c/x`, `/cygdrive/c/x` or `/mnt/c/x` word as the Windows path Git Bash's programs and WSL give it; none for another word. */
function posixDrivePath(word: string): string[] {
  const converted = normalizeWindowsShellPath(word);
  return converted === word ? [] : [path.win32.resolve(converted)];
}

/** `written` opened relative to `base`; elsewhere than win32 a `..` in it kept for the kernel's walk through links. */
function openedFrom(base: string, written: string): string {
  if (process.platform === 'win32' || !written.split('/').includes('..')) return path.resolve(base, written);
  return path.isAbsolute(written) ? written : `${base.replace(/\/+$/, '')}/${written}`;
}

/**
 * The paths a file: URL names (docs/permissions.md "Control files"). Read first by hand, as curl and Python's urllib decode one,
 * since Node's URL parser refuses an encoded separator and collapses a `..` before the links it follows are known; then also as
 * Node's parser and `fileURLToPath` read it, where they take it. A drive after the slashes is a path on win32, as curl and Node
 * read `file://C:\x`; the host ends at the first `/` or `\`, and an empty, `localhost` or `127.0.0.1` host, with or without one
 * trailing dot, is this computer. On win32 any other host is a UNC host; elsewhere its path part is read, as urllib and a
 * program's own parser may open it. Every `%XX` byte is decoded, an encoded separator and `.` included, and each `..` is kept. A
 * query is read both as cut, as curl does, and as part of the path, as urllib does. Undefined for a word that is no file: URL.
 */
function fileUrlPaths(word: string): string[] | undefined {
  if (!/^file:/i.test(word)) return undefined;
  const url = word.slice('file:'.length).split('#', 1)[0]!;
  const found = new Set<string>();
  for (const whole of new Set([url, url.split('?', 1)[0]!])) {
    const located = urlPathOf(whole);
    // Node's parser reads a `\` as a `/`, curl as a name's character
    for (const spelled of process.platform !== 'win32' && located.includes('\\') ? [located, located.replace(/\\/g, '/')] : [located]) {
      const decoded = percentDecoded(spelled);
      if (decoded !== undefined) found.add(process.platform === 'win32' ? decoded.replace(/^[\\/](?=[A-Za-z][:|](?:[\\/]|$))/, '').replace(/^([A-Za-z])\|/, '$1:') : decoded);
    }
  }
  const parsed = nodeFileUrlPath(word);
  if (parsed !== undefined) found.add(parsed);
  return [...found];
}

/** The path part of a file: URL's text after `file:`, its host read as curl, urllib and the WHATWG parser read one. */
function urlPathOf(url: string): string {
  const unslashed = url.replace(/^[\\/]+/, '');
  if (process.platform === 'win32' && /^[A-Za-z][:|](?:[\\/]|$)/.test(unslashed)) return unslashed;
  if (!/^[\\/]{2}/.test(url)) return url;
  const after = url.slice(2);
  const split = after.search(/[\\/]/);
  const host = split < 0 ? after : after.slice(0, split);
  const rest = split < 0 ? '/' : after.slice(split);
  if (host === '' || /^(?:localhost|127\.0\.0\.1)\.?$/i.test(host) || process.platform !== 'win32') return rest;
  return `//${host}${rest}`;
}

/** The path Node's URL parser and `fileURLToPath` give a file: URL, as a Node program opens it; undefined where either refuses it. */
function nodeFileUrlPath(word: string): string | undefined {
  try {
    return fileURLToPath(new URL(word));
  } catch {
    return undefined;
  }
}

/** `text` with each `%XX` read as one byte of UTF-8; undefined where a decoded NUL makes curl refuse it. */
function percentDecoded(text: string): string | undefined {
  const parts: Buffer[] = [];
  let at = 0;
  for (const escape of text.matchAll(/%[0-9A-Fa-f]{2}/g)) {
    parts.push(Buffer.from(text.slice(at, escape.index), 'utf8'), Buffer.from([Number.parseInt(escape[0].slice(1), 16)]));
    at = escape.index + escape[0].length;
  }
  parts.push(Buffer.from(text.slice(at), 'utf8'));
  const bytes = Buffer.concat(parts);
  return bytes.includes(0) ? undefined : bytes.toString('utf8');
}

/** Whether `fileURLToPath` refused a file: URL as no path of this computer. */
function refusedFileUrl(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ERR_INVALID_FILE_URL_PATH' || code === 'ERR_INVALID_FILE_URL_HOST' || err instanceof URIError;
}

/** A brace word's unescaped `$NAME`, which bash reads once its braces are expanded (`$HO{ME,X}`), as `${NAME}`. */
function namedVariables(word: string): string {
  return word.replace(/\\[\s\S]|\$\{[^}]*\}|\$\(\)|\$([A-Za-z_]\w*)/g, (whole, name?: string) => (name === undefined ? whole : `\${${name}}`));
}

/** Where the last unknown part of a word ends: after a `${...}`, `$(...)`, `$NAME`, `%NAME%` or a backtick pair. */
function lastUnknownEnd(text: string): number {
  let end = 0;
  for (const match of text.matchAll(/\$\{[^}]*\}|\$\([^)]*\)|\$(?:env:)?[A-Za-z_]\w*|%[A-Za-z_][\w()]*%|`[^`]*`/g)) end = match.index + match[0].length;
  return end;
}

/** A comparable path on win32 without any segment's NTFS stream suffix, which names the same file or folder (`dir/:` is `dir`). */
function streamless(key: string): string {
  if (process.platform !== 'win32') return key;
  const drive = /^[a-z]:/.exec(key)?.[0] ?? '';
  const parts = key.slice(drive.length).split('/').map((part) => part.split(':')[0]!);
  while (parts.length > 1 && parts.at(-1) === '') parts.pop();
  return drive + parts.join('/');
}

/** Whether comparable path `target` is `parent` or below it. */
function atOrBelowKey(target: string, parent: string): boolean {
  return target === parent || target.startsWith(parent.endsWith('/') ? parent : `${parent}/`);
}

/** A word written as an absolute path in any shell: a drive, a UNC or root path, the home's spellings expanded. */
function isAbsoluteSpelling(text: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|[\\/])/.test(text);
}

const CASELESS = process.platform === 'win32' || process.platform === 'darwin';

/** Text with `/` for every separator, without the case the file system ignores. */
function comparable(text: string): string {
  const slashed = text.replace(/\\/g, '/');
  return CASELESS ? slashed.toLowerCase() : slashed;
}

/** A resolved path with `/` for every separator and its drive letter in upper case, its other case kept, as the link index keys it (`linkKey`). */
function exactKey(text: string): string {
  const slashed = text.replace(/\\/g, '/');
  return process.platform === 'win32' ? slashed.replace(/^[a-z]:/, (drive) => drive.toUpperCase()) : slashed;
}

/** Each entry's path below the home, in `comparable` form. */
function homeTails(entries: readonly ControlEntry[], home: string): { tail: string; entry: ControlEntry }[] {
  const tails: { tail: string; entry: ControlEntry }[] = [];
  for (const entry of entries) {
    const relative = path.relative(home, entry.path);
    if (relative === '' || path.isAbsolute(relative) || relative.startsWith('..')) continue;
    tails.push({ tail: comparable(relative), entry });
  }
  return tails;
}
