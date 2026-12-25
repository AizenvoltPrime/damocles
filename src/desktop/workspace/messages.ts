// WorkspaceContract: a ProjectWorkspace served over the `workspace` channel. The client allocates every watch and run id and
// the host checks each belongs to the connection that opened it; streams arrive as events keyed by that id.

import { CLI_RELAY, CLI_RELAY_ANSWER, type CliRelay, type CliRelayAnswer } from '../cli/cli-protocol';
import type { Call, Contract, Tables } from '../core-protocol/messages';
import { MAX_DATA_CHARS, MAX_ITEMS, MAX_KEY_CHARS, MAX_MESSAGE_CHARS, MAX_PATH_CHARS } from '../core-protocol/messages';
import { arr, bool, bytes, data, dict, either, finite, int, INVALID, localized, maybe, nonEmpty, none, num, obj, oneOf, opt, str, streamId, type Parser } from '../core-protocol/schema';
import type { WalkIgnore } from '../../core/search-walk';
import { isRelativeFilePath } from '../../shared/relative-path';
import type { LocalizedText } from '../../shared/localized-text';
import type { ConfineRefusal, Confined, HostLinkRefusal, Project } from '../local-services/confine';
import { isValidFileName } from '../preload/file-names';
import type { FileEntry } from '../preload/shell-channels';
import { MAX_EDITOR_TEXT_CHARS } from '../preload/shell-channels';
import { MAX_KEPT_SHELL_SEQUENCE_CHARS, MAX_TERMINAL_SCREEN_CHARS, TERMINAL_ICONS, type TerminalLinkKind } from '../preload/terminal-channels';
import { isTerminalId, parseHostMessage, parseHostRequest, parseTerminalView, type HostMessage, type HostRequest, type TerminalView } from '../pty-host/protocol';
import { OUTSIDE_LISTING_MAX_ENTRIES, type BrowseResult, type DeleteResult, type EntryResult, type OutsideListing, type OutsideResolution, type WatchEvent } from './file-system';
import type { FormatResolution } from './format/formatter';
import type { HostOutcome, HostRoot } from './format/formatter-hosts';
import { MAX_NAME_PREFIX_LENGTH } from './outside-listing';
import type { RgEvent, SearchRequest, SearchRunEnd } from './search/search-runner';
import type { ProjectFileLocation } from './search/types';
import type { ShellInjectionRequest } from './terminal/terminal-backend';
import type { TerminalProfile } from './terminal/profiles';
import type { LiveTerminal } from './terminal/terminal-backend';
import type { FolderListing } from './tree-listing';
import { WALK_BATCH_FILES } from '../../core/search-walk/walk-protocol';
import { MOVE_LEFT_LISTED, WALK_PAGE_ENTRIES, type ClashesResult, type FileStamp, type MoveResult, type PreviewRead, type TransferFailure, type TransferKind, type TransferResult } from './transfer-ops';

// The largest message: a terminal screen of MAX_TERMINAL_SCREEN_CHARS UTF-16 units and its kept shell sequences'
// MAX_KEPT_SHELL_SEQUENCE_CHARS, at most 3 UTF-8 bytes each, plus its envelope.
export const WORKSPACE_MAX_MESSAGE_BYTES: number = 3 * (MAX_TERMINAL_SCREEN_CHARS + MAX_KEPT_SHELL_SEQUENCE_CHARS) + 1024 * 1024;

// EntryIdentity's bigints cross as decimal strings: the codec has no bigint tag.
export interface WireIdentity {
  readonly dev: string;
  readonly ino: string;
  readonly birthtimeNs: string;
}

// A refusal as a host gives it: never 'oldDaemon', which only a client answers
export type WireRefusal = ConfineRefusal<HostLinkRefusal>;

// sessionStore: ConfinedEntry's, which an older host never sends
export type WireConfinedEntry =
  | { readonly ok: true; readonly path: string; readonly folder: boolean; readonly identity: WireIdentity; readonly sessionStore?: true }
  | WireRefusal;

// FileBytes with its bytes as the Uint8Array the codec decodes; the client wraps it in a Buffer. sessionFile: feature sessionFiles.
export type WireFileBytes =
  | { readonly kind: 'bytes'; readonly bytes: Uint8Array; readonly mtimeMs: number; readonly dev: number; readonly ino: number; readonly sessionFile?: true }
  | { readonly kind: 'missing'; readonly sessionFile?: true }
  | { readonly kind: 'tooLarge'; readonly bytes: number }
  | { readonly kind: 'notAFile'; readonly folder: boolean }
  | { readonly kind: 'unreadable'; readonly error: string; readonly code?: string };

export interface WireHostSettingsRead {
  readonly path: string;
  readonly read: WireFileBytes | { readonly kind: 'outside' };
}

// The pty host requests a client posts; killAll and shutdown never cross, a client detaches instead.
export type TerminalPost = Exclude<HostRequest, { readonly type: 'killAll' | 'shutdown' }>;

// hostPid: the terminal's terminal host
export interface TerminalResponding {
  readonly id: string;
  readonly hostPid: number;
  readonly responding: boolean;
}

export interface WatchLimits {
  readonly roots: readonly string[];
  readonly limit: number | null;
}

export interface PtyHostEnd {
  readonly code: number;
  readonly reason: string | null;
  readonly error: string | null;
}

// TransferEntry with its identity as decimal strings
export interface WireTransferEntry {
  readonly relativePath: string;
  readonly kind: TransferKind;
  readonly size: number;
  readonly mode: number;
  readonly mtimeMs: number;
  readonly linkTarget?: string;
  readonly identity: WireIdentity;
  readonly unreadable?: string;
  readonly error?: string;
}

// ClashesResult with its identities as decimal strings
export type WireClashesResult =
  | { readonly ok: true; readonly clashes: ReadonlyArray<{ readonly name: string; readonly kind: TransferKind; readonly identity?: WireIdentity } | null>; readonly folder?: WireIdentity }
  | Exclude<ClashesResult<HostLinkRefusal>, { readonly ok: true }>;

export interface WalkPage {
  readonly entries: readonly WireTransferEntry[];
  // the walk ended and its id is free
  readonly done: boolean;
}

export type WireReadResult =
  | { readonly ok: true; readonly size: number }
  | { readonly ok: false; readonly reason: 'outside' | 'missing' | 'failed' | 'notAFile'; readonly code?: string; readonly refusal?: HostLinkRefusal; readonly error?: LocalizedText };

// resolvedPath and folder (feature files.readFileRange.resolvedPath) and stamp (feature files.readRange.stamp): ReadRangeResult's
export type WireReadRangeResult =
  | { readonly ok: true; readonly size: number; readonly offset: number; readonly length: number; readonly resolvedPath?: string; readonly stamp?: FileStamp }
  | { readonly ok: false; readonly reason: 'outside' | 'missing' | 'failed' | 'notAFile'; readonly code?: string; readonly folder?: boolean };

// OutsideRangeResult as it crosses: resolvedPath is the file's native realpath on the host; stamp as files.readFileRange's
export type WireReadOutsideRangeResult =
  | { readonly ok: true; readonly size: number; readonly offset: number; readonly length: number; readonly resolvedPath: string; readonly stamp?: FileStamp }
  | { readonly ok: false; readonly reason: 'outside' | 'missing' | 'failed' | 'notAFile' | 'sessionFile'; readonly code?: string; readonly folder?: boolean };

// The rule a project path is confined under: follow, throughLinks; absent, withinProject (feature files.links).
export interface Links {
  readonly links?: 'follow';
}

export interface WorkspaceRequests {
  // spell: answer Confined.spelling too; a host without it answers none
  'files.confineExisting': Call<{ readonly project: Project; readonly relativePath: string; readonly spell?: true } & Links, Confined<HostLinkRefusal>>;
  'files.confineMissing': Call<{ readonly project: Project; readonly relativePath: string } & Links, Confined<HostLinkRefusal>>;
  'files.entry': Call<{ readonly project: Project; readonly relativePath: string } & Links, WireConfinedEntry>;
  'files.projectOfPath': Call<{ readonly projects: readonly Project[]; readonly target: string }, { readonly project: Project; readonly relativePath: string; readonly path: string } | undefined>;
  'files.realpath': Call<{ readonly target: string }, string | undefined>;
  // folderKey(path) on the host, for the project's key; reads no disk
  'files.folderKey': Call<{ readonly path: string }, string>;
  'files.read': Call<{ readonly path: string; readonly limitBytes?: number }, WireFileBytes>;
  // fails with WriteRefusedError by name, with its refusal; sessionFile only from a daemon listing sessionFiles
  'files.writeInPlace': Call<{ readonly project: Project; readonly location: ProjectFileLocation; readonly bytes: Uint8Array } & Links, number>;
  // the host's own ~/.damocles/settings.json, which the host names itself
  'files.readHostSettings': Call<object, WireHostSettingsRead>;
  'files.writeHostSettings': Call<{ readonly bytes: Uint8Array }, number>;
  // a file outside every project, checked by the host's own rules (feature files.outside); a write fails with
  // WriteRefusedError by name, with its refusal, sessionFile as files.writeInPlace
  'files.resolveOutside': Call<{ readonly target: string }, OutsideResolution>;
  'files.readOutside': Call<{ readonly path: string; readonly limitBytes?: number }, WireFileBytes | { readonly kind: 'outside' }>;
  'files.writeOutside': Call<{ readonly path: string; readonly bytes: Uint8Array }, number>;
  // (feature files.readOutsideRange) files.readFileRange's span of a file outside every project under files.readOutside's
  // checks, a session file refused; answered before the bytes, which follow on stream
  'files.readOutsideRange': Call<{ readonly path: string; readonly stream: number; readonly offset: number; readonly length: number }, WireReadOutsideRangeResult>;
  // a typed folder outside every project, its entries whose name starts with prefix (feature files.listOutside); main only
  'files.listOutside': Call<{ readonly folder: string; readonly prefix: string }, OutsideListing>;
  // an entry's or a transfer's sessionFile reaches only a client whose attach lists files.sessionFileRefusal; any other
  // reads 'failed' with the refusal's English text as its message (workspace-host.ts)
  'files.createEntry': Call<{ readonly project: Project; readonly relativeDir: string; readonly name: string; readonly kind: 'file' | 'dir' } & Links, EntryResult<HostLinkRefusal>>;
  'files.renameEntry': Call<{ readonly project: Project; readonly relativePath: string; readonly newName: string } & Links, EntryResult<HostLinkRefusal>>;
  'files.deleteEntry': Call<{ readonly project: Project; readonly relativePath: string; readonly confirmed: WireIdentity } & Links, DeleteResult<HostLinkRefusal>>;
  'files.trash': Call<{ readonly path: string }, void>;
  'files.isDirectory': Call<{ readonly target: string }, boolean>;
  // each relative path's mtime under folder, joined on the host; undefined for one it cannot read
  'files.mtimes': Call<{ readonly folder: string; readonly relativePaths: readonly string[] }, ReadonlyArray<number | undefined>>;
  'files.browse': Call<{ readonly folder: string }, BrowseResult>;
  'files.watch': Call<{ readonly watchId: number; readonly base: string; readonly glob: string }, void>;
  'files.unwatch': Call<{ readonly watchId: number }, void>;
  // the watched folders whose tree ran out of inotify watches, and fs.inotify.max_user_watches (null when unreadable)
  'files.watchLimits': Call<object, WatchLimits>;
  // an lstat walk of the item, the first page; files.walkNext pages on until done, files.walkEnd stops it early
  'files.walk': Call<{ readonly walkId: number; readonly project: Project; readonly relativePath: string } & Links, WalkPage>;
  'files.walkNext': Call<{ readonly walkId: number }, WalkPage>;
  'files.walkEnd': Call<{ readonly walkId: number }, void>;
  'files.clashes': Call<{ readonly project: Project; readonly relativeDir: string; readonly names: readonly string[] } & Links, WireClashesResult>;
  // the bytes arrive on stream, a stream the client opened; an end before size bytes leaves no file
  'files.receiveFile': Call<{ readonly project: Project; readonly relativeDir: string; readonly name: string; readonly stream: number; readonly mode: number; readonly mtimeMs: number; readonly replace: boolean; readonly size: number } & Links, TransferResult<HostLinkRefusal>>;
  // answered before the bytes, which follow on stream, a stream the client opened; the client ending its side stops them
  'files.readFile': Call<{ readonly project: Project; readonly relativePath: string; readonly stream: number } & Links, WireReadResult>;
  // (feature files.readFileRange.resolvedPath) as files.readFile under withinProject, for at most length bytes from offset, a
  // negative offset counting from the end; preview: an HTML preview's read instead (PreviewRead)
  'files.readFileRange': Call<{ readonly project: Project; readonly relativePath: string; readonly stream: number; readonly offset: number; readonly length: number; readonly preview?: PreviewRead }, WireReadRangeResult>;
  'files.copy': Call<{ readonly from: Project; readonly relativePath: string; readonly to: Project; readonly toDir: string; readonly name: string; readonly replace: boolean } & Links, TransferResult<HostLinkRefusal>>;
  'files.move': Call<{ readonly from: Project; readonly relativePath: string; readonly to: Project; readonly toDir: string; readonly name: string; readonly replace: boolean } & Links, MoveResult<HostLinkRefusal>>;
  // mode (feature files.folderMode): the source folder's, which a POSIX host creates it with under its umask
  'files.makeFolder': Call<{ readonly project: Project; readonly relativeDir: string; readonly name: string; readonly mode?: number } & Links, TransferResult<HostLinkRefusal>>;
  // within: the folder the link must resolve inside on the host, every link on the way followed
  'files.makeLink': Call<{ readonly project: Project; readonly relativeDir: string; readonly name: string; readonly target: string; readonly replace: boolean; readonly within?: string } & Links, TransferResult<HostLinkRefusal>>;
  // a link made with within, checked again once every link of the transfer landed (feature files.verifyLink)
  'files.verifyLink': Call<{ readonly project: Project; readonly relativePath: string; readonly within: string } & Links, TransferResult<HostLinkRefusal>>;
  'files.removeFolder': Call<{ readonly project: Project; readonly relativePath: string; readonly confirmed: WireIdentity } & Links, TransferResult<HostLinkRefusal>>;
  'tree.list': Call<{ readonly project: Project; readonly relativeDir: string; readonly excludes: readonly string[] } & Links, FolderListing<HostLinkRefusal>>;
  // (feature search.walk) the host's walk lists the files below cwd and rg matches them with match, its matching flags, and pattern;
  // walk.followLinks: feature files.links
  'search.run': Call<{ readonly runId: number; readonly cwd: string; readonly match: readonly string[]; readonly pattern: string; readonly walk: SearchRequest['walk'] }, void>;
  'search.kill': Call<{ readonly runId: number }, void>;
  // (feature quickOpen.walk) the host's walk lists the files, sent as quickOpen.files; followLinks: feature files.links
  'quickOpen.list': Call<{ readonly runId: number; readonly root: string; readonly ignore: WalkIgnore; readonly followLinks?: true; readonly excludes: readonly string[] }, void>;
  'quickOpen.kill': Call<{ readonly runId: number }, void>;
  'format.resolve': Call<{ readonly root: string; readonly file: string; readonly untrusted: readonly string[] }, FormatResolution>;
  'format.format': Call<{ readonly target: HostRoot; readonly request: { readonly prettier: string; readonly config: string | null; readonly file: string; readonly text: string } }, HostOutcome>;
  // the project keys this connection formats; the host keeps the union over its connections
  'format.retain': Call<{ readonly projectKeys: readonly string[] }, void>;
  'format.release': Call<{ readonly projectKey: string }, void>;
  'format.running': Call<{ readonly projectKey: string }, boolean>;
  'terminals.detectProfiles': Call<object, readonly TerminalProfile[]>;
  'terminals.environment': Call<{ readonly locale: string }, Readonly<Record<string, string>>>;
  'terminals.injection': Call<{ readonly request: ShellInjectionRequest }, { readonly args: readonly string[]; readonly env: Readonly<Record<string, string>> } | undefined>;
  'terminals.linkKind': Call<{ readonly project: Project; readonly relativePath: string } & Links, TerminalLinkKind | null>;
  // every terminal the host keeps; posting serialize for one attaches this connection to it
  'terminals.list': Call<object, readonly LiveTerminal[]>;
  // (feature terminals.notResponding) ends a terminal host that is not responding, and with it every terminal it holds;
  // ended false, and nothing touched, for any other pid
  'terminals.endHost': Call<{ readonly hostPid: number }, { readonly ended: boolean }>;
  // the host's Windows build, which its screens and its terminals' views give xterm; null off Windows
  'terminals.windowsBuild': Call<object, number | null>;
}

export interface WorkspaceClientEvents {
  // projectKey: the native key of the spawn's project, for control.listRuns
  'terminals.post': { readonly request: TerminalPost; readonly projectKey?: string };
  // this connection stops receiving every terminal; none is killed (a post's detach leaves one terminal)
  'terminals.detach': Record<string, never>;
}

export interface WorkspaceHostEvents {
  'files.watchEvent': { readonly watchId: number } & WatchEvent;
  // a watched folder's tree ran out of inotify watches: changes in some of its folders go unseen
  'files.watchLimit': { readonly root: string; readonly limit: number | null };
  'search.event': { readonly runId: number; readonly event: RgEvent };
  'search.dropped': { readonly runId: number };
  'search.end': { readonly runId: number; readonly end: SearchRunEnd };
  // '/'-separated paths below the listing's root, at most WALK_BATCH_FILES
  'quickOpen.files': { readonly runId: number; readonly files: readonly string[] };
  'quickOpen.end': { readonly runId: number; readonly error?: string };
  // a pty host message for a terminal this connection spawned or attached
  'terminals.message': { readonly message: HostMessage };
  // (feature terminals.notResponding, sent only to a client listing it) a terminal this connection views: its terminal host
  // stopped responding, or answers again
  'terminals.responding': TerminalResponding;
  // from a daemon that forks a pty host: it ended, and every terminal it held is gone. A daemon whose terminals run in
  // terminal hosts never sends it
  'terminals.hostExit': PtyHostEnd;
}

export interface ClientToWorkspace extends Contract {
  readonly requests: WorkspaceRequests;
  readonly events: WorkspaceClientEvents;
  readonly mirrors: Record<string, never>;
  readonly panelOps: Record<string, never>;
}

export interface WorkspaceToClientRequests {
  // a damocles command in one of this connection's terminals; answered once main handled it, after its tabs
  // closed for --wait
  'cli.request': Call<CliRelay, CliRelayAnswer>;
}

export interface WorkspaceToClient extends Contract {
  readonly requests: WorkspaceToClientRequests;
  readonly events: WorkspaceHostEvents;
  readonly mirrors: Record<string, never>;
  readonly panelOps: Record<string, never>;
}

const method = <P, R>(params: Parser<P>, result: Parser<R>): { readonly params: Parser<P>; readonly result: Parser<R> } => ({ params, result });

const filePath = nonEmpty(MAX_PATH_CHARS);
const relative = str(MAX_PATH_CHARS);
const key = nonEmpty(MAX_PATH_CHARS);
const message = str(MAX_MESSAGE_CHARS);
const runId = int(1, Number.MAX_SAFE_INTEGER);
const done = none;
const nothing = obj({});
const nul: Parser<null> = (raw) => (raw === null ? null : INVALID);
const lit = <const T extends string>(value: T): Parser<T> => oneOf([value] as const);
const confineFailure = oneOf(['outside', 'missing', 'failed'] as const);
const decimal: Parser<string> = (raw) => (typeof raw === 'string' && /^-?\d{1,40}$/.test(raw) ? raw : INVALID);
const env = dict(str(32_767), 32_767, 4096);
const args = arr(str(MAX_PATH_CHARS), MAX_ITEMS);
const globs = arr(str(MAX_PATH_CHARS), MAX_ITEMS);
const walkIgnore: Parser<WalkIgnore> = obj({ files: bool, global: bool, parents: bool });
// a file a listing names, which main joins to its root
const relativeFile: Parser<string> = (raw) => (isRelativeFilePath(raw) ? raw : INVALID);

// one entry name, checked against the platform of the host that joins it to a folder
const fileName: Parser<string> = (raw) => (isValidFileName(raw, process.platform) ? raw : INVALID);
const project: Parser<Project> = obj({ key, fsPath: filePath, name: str(MAX_PATH_CHARS) });
const okTrue: Parser<true> = (raw) => (raw === true ? true : INVALID);
const okFalse: Parser<false> = (raw) => (raw === false ? false : INVALID);
// a host's refusal: 'oldDaemon' is a client's own answer, never one a host sends
const linkRefusal = opt(lit<HostLinkRefusal>('share'));
// a failed walk's or stat's own words
const failureText = opt(localized(MAX_MESSAGE_CHARS));
const confinedResult: Parser<Confined<HostLinkRefusal>> = either(
  obj({ ok: okTrue, path: filePath, via: opt(obj({ link: relativeFile, realRoot: filePath })), spelling: opt(relativeFile) }),
  obj({ ok: okFalse, reason: confineFailure, refusal: linkRefusal, error: failureText }),
);
const links = opt(lit('follow'));
const identity: Parser<WireIdentity> = obj({ dev: decimal, ino: decimal, birthtimeNs: decimal });
const location: Parser<ProjectFileLocation> = obj({ path: filePath, projectKey: key, relativePath: relative });
const entryResult: Parser<EntryResult<HostLinkRefusal>> = either(
  obj({ ok: okTrue }),
  obj({ ok: okFalse, reason: oneOf(['outside', 'missing', 'failed', 'exists', 'sessionFile'] as const), message: opt(message), refusal: linkRefusal, error: failureText }),
);
const deleteResult: Parser<DeleteResult<HostLinkRefusal>> = either(
  obj({ ok: okTrue }),
  obj({ ok: okFalse, reason: oneOf(['outside', 'missing', 'failed', 'changed', 'sessionFile'] as const), message: opt(message), refusal: linkRefusal, error: failureText }),
);
// a link's own target text, which the renderer shows: no control character
const linkText: Parser<string> = (raw) => (typeof raw === 'string' && raw.length <= MAX_PATH_CHARS && !/\p{Cc}/u.test(raw) ? raw : INVALID);
const fileEntry: Parser<FileEntry> = obj({ name: nonEmpty(MAX_PATH_CHARS), kind: oneOf(['file', 'dir'] as const), ignored: opt(okTrue), link: opt(obj({ target: linkText, broken: opt(okTrue) })) });
const folderListing: Parser<FolderListing<HostLinkRefusal>> = either(
  obj({ ok: okTrue, entries: arr(fileEntry, MAX_ITEMS) as Parser<FileEntry[]>, via: opt(obj({ link: relativeFile, realRoot: filePath })) }),
  obj({ ok: okFalse, reason: confineFailure, refusal: linkRefusal, error: failureText }),
);
const fileBytes: Parser<WireFileBytes> = either(
  either(obj({ kind: lit('bytes'), bytes: bytes(MAX_DATA_CHARS), mtimeMs: num, dev: num, ino: num, sessionFile: opt(okTrue) }), obj({ kind: lit('missing'), sessionFile: opt(okTrue) })),
  either(obj({ kind: lit('tooLarge'), bytes: int(0, Number.MAX_SAFE_INTEGER) }), either(obj({ kind: lit('notAFile'), folder: bool }), obj({ kind: lit('unreadable'), error: message, code: opt(str(64)) }))),
);
const outsideEntryKind = oneOf(['file', 'folder', 'other'] as const);
const outsideResolution: Parser<OutsideResolution> = either(
  either(obj({ kind: outsideEntryKind, path: filePath }), obj({ kind: lit('share'), path: filePath, entry: outsideEntryKind })),
  either(obj({ kind: lit('missing') }), obj({ kind: lit('outside'), reason: oneOf(['share', 'name'] as const) })),
);
// the text after a typed path's last separator: the start of one name, so no separator, NUL or other control character
const namePrefix: Parser<string> = (raw) => (typeof raw === 'string' && raw.length <= MAX_NAME_PREFIX_LENGTH && !/[\\/\p{Cc}]/u.test(raw) ? raw : INVALID);
// one entry of a folder, which main joins to it: no separator a POSIX host has, no NUL or other control character, no dot name
const listedName: Parser<string> = (raw) => (typeof raw === 'string' && raw.length > 0 && raw.length <= MAX_PATH_CHARS && raw !== '.' && raw !== '..' && !/[/\p{Cc}]/u.test(raw) ? raw : INVALID);
const outsideListing: Parser<OutsideListing> = either(
  obj({
    kind: lit('folder'),
    path: filePath,
    entries: arr(obj({ name: listedName, kind: oneOf(['dir', 'file'] as const), link: bool, target: opt(filePath) }), OUTSIDE_LISTING_MAX_ENTRIES),
    truncated: bool,
  }),
  obj({ kind: oneOf(['missing', 'outside', 'notAFolder', 'denied'] as const) }),
);
const browseResult: Parser<BrowseResult> = either(obj({ ok: okTrue, path: filePath, folders: arr(nonEmpty(MAX_PATH_CHARS), MAX_ITEMS) }), obj({ ok: okFalse, reason: oneOf(['missing', 'failed'] as const) }));
const rgEvent: Parser<RgEvent> = obj({ type: nonEmpty(64), data: data(MAX_DATA_CHARS) as Parser<Record<string, unknown>> });
const searchEnd: Parser<SearchRunEnd> = either(obj({ code: either(int(-(2 ** 31), 2 ** 32), nul), stderr: message, openedElsewhere: opt(bool) }), obj({ error: message }));
const hostRoot: Parser<HostRoot> = obj({ key, root: filePath });
const formatResolution: Parser<FormatResolution> = either(
  either(
    either(obj({ kind: oneOf(['missing', 'outsideRoot', 'notInstalled', 'none'] as const) }), obj({ kind: lit('nestedUntrusted'), fsPath: filePath })),
    either(obj({ kind: lit('prettierOutside'), packageDir: filePath }), obj({ kind: lit('unsupported'), version: str(256) })),
  ),
  either(
    obj({ kind: lit('configOutside'), path: filePath }),
    obj({ kind: lit('prettier'), root: filePath, file: filePath, entry: filePath, version: str(256), config: either(filePath, nul) }),
  ),
);
const hostOutcome: Parser<HostOutcome> = either(
  either(obj({ kind: lit('formatted'), text: str(MAX_EDITOR_TEXT_CHARS) }), obj({ kind: lit('ignored') })),
  either(either(obj({ kind: lit('refused'), path: filePath }), obj({ kind: lit('error'), message })), obj({ kind: lit('timeout'), starting: bool })),
);
const profile: Parser<TerminalProfile> = obj({ id: nonEmpty(MAX_KEY_CHARS), name: str(MAX_KEY_CHARS), file: filePath, args, icon: oneOf(TERMINAL_ICONS) });
const injectionRequest: Parser<ShellInjectionRequest> = obj({ file: filePath, args, nonce: nonEmpty(256), env });
const terminalView: Parser<TerminalView> = (raw) => parseTerminalView(raw) ?? INVALID;
const terminalId: Parser<string> = (raw) => (isTerminalId(raw) ? raw : INVALID);
const hostPid = int(1, 2 ** 32);
const liveTerminal: Parser<LiveTerminal> = obj({ id: terminalId, pid: int(0, 2 ** 32), cols: int(1, 100_000), rows: int(1, 100_000), view: opt(terminalView), notRespondingHost: opt(hostPid) });
const terminalPost: Parser<TerminalPost> = (raw) => {
  const request = parseHostRequest(raw);
  return request === undefined || request.type === 'killAll' || request.type === 'shutdown' ? INVALID : request;
};
const hostMessage: Parser<HostMessage> = (raw) => parseHostMessage(raw) ?? INVALID;
const exitCode = int(-(2 ** 31), 2 ** 32);
const transferKind = oneOf(['file', 'dir', 'link', 'other'] as const);
const errno = str(64);
const transferFailure: Parser<TransferFailure> = oneOf(['outside', 'missing', 'failed', 'exists', 'invalidName', 'incomplete', 'unsupported', 'notFolder', 'notAFile', 'intoItself', 'notEmpty', 'changed', 'sessionFile'] as const);
const transferFailed = obj({ ok: okFalse, reason: transferFailure, code: opt(errno), message: opt(message), refusal: linkRefusal, error: failureText });
const transferResult: Parser<TransferResult<HostLinkRefusal>> = either(obj({ ok: okTrue }), transferFailed);
const moveResult: Parser<MoveResult<HostLinkRefusal>> = either(obj({ ok: okTrue, left: arr(relative, MOVE_LEFT_LISTED), leftMore: opt(int(1, Number.MAX_SAFE_INTEGER)) }), transferFailed);
const size = int(0, Number.MAX_SAFE_INTEGER);
// names and link targets from the walked host are checked by the receiver, never here, so an odd name skips one item
const transferEntry: Parser<WireTransferEntry> = obj({
  relativePath: relative,
  kind: transferKind,
  size,
  mode: int(0, 0o7777),
  mtimeMs: finite,
  linkTarget: opt(str(MAX_PATH_CHARS)),
  identity,
  unreadable: opt(errno),
  error: opt(errno),
});
const walkPage: Parser<WalkPage> = obj({ entries: arr(transferEntry, WALK_PAGE_ENTRIES), done: bool });
const clash = either(obj({ name: nonEmpty(MAX_PATH_CHARS), kind: transferKind, identity: opt(identity) }), nul);
const clashesResult: Parser<WireClashesResult> = either(
  obj({ ok: okTrue, clashes: arr(clash, MAX_ITEMS), folder: opt(identity) }),
  obj({ ok: okFalse, reason: oneOf(['outside', 'missing', 'failed', 'notFolder'] as const), code: opt(errno), message: opt(message), refusal: linkRefusal, error: failureText }),
);
const readFailed = obj({ ok: okFalse, reason: oneOf(['outside', 'missing', 'failed', 'notAFile'] as const), code: opt(errno), refusal: linkRefusal, error: failureText });
const readResult: Parser<WireReadResult> = either(obj({ ok: okTrue, size }), readFailed);
const fileStamp = obj({ mtimeMs: finite, ino: decimal });
const readRangeResult: Parser<WireReadRangeResult> = either(obj({ ok: okTrue, size, offset: size, length: size, resolvedPath: opt(relative), stamp: opt(fileStamp) }), obj({ ok: okFalse, reason: oneOf(['outside', 'missing', 'failed', 'notAFile'] as const), code: opt(errno), folder: opt(bool) }));
const readOutsideRangeResult: Parser<WireReadOutsideRangeResult> = either(
  obj({ ok: okTrue, size, offset: size, length: size, resolvedPath: filePath, stamp: opt(fileStamp) }),
  obj({ ok: okFalse, reason: oneOf(['outside', 'missing', 'failed', 'notAFile', 'sessionFile'] as const), code: opt(errno), folder: opt(bool) }),
);
const rangeOffset = int(-Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);

export const CLIENT_TO_WORKSPACE: Tables<ClientToWorkspace> = {
  requests: {
    'files.confineExisting': method(obj({ project, relativePath: relative, links, spell: opt(okTrue) }), confinedResult),
    'files.confineMissing': method(obj({ project, relativePath: relative, links }), confinedResult),
    'files.entry': method(
      obj({ project, relativePath: relative, links }),
      either(obj({ ok: okTrue, path: filePath, folder: bool, identity, sessionStore: opt(okTrue) }), obj({ ok: okFalse, reason: confineFailure, refusal: linkRefusal, error: failureText })),
    ),
    'files.projectOfPath': method(obj({ projects: arr(project, MAX_ITEMS), target: filePath }), maybe(obj({ project, relativePath: relative, path: filePath }))),
    'files.realpath': method(obj({ target: filePath }), maybe(filePath)),
    'files.folderKey': method(obj({ path: filePath }), filePath),
    'files.read': method(obj({ path: filePath, limitBytes: opt(int(0, MAX_DATA_CHARS)) }), fileBytes),
    'files.writeInPlace': method(obj({ project, location, bytes: bytes(MAX_DATA_CHARS), links }), num),
    'files.readHostSettings': method(nothing, obj({ path: filePath, read: either(fileBytes, obj({ kind: lit('outside') })) })),
    'files.writeHostSettings': method(obj({ bytes: bytes(MAX_DATA_CHARS) }), num),
    'files.resolveOutside': method(obj({ target: filePath }), outsideResolution),
    'files.readOutside': method(obj({ path: filePath, limitBytes: opt(int(0, MAX_DATA_CHARS)) }), either(fileBytes, obj({ kind: lit('outside') }))),
    'files.writeOutside': method(obj({ path: filePath, bytes: bytes(MAX_DATA_CHARS) }), num),
    'files.readOutsideRange': method(obj({ path: filePath, stream: streamId, offset: rangeOffset, length: size }), readOutsideRangeResult),
    'files.listOutside': method(obj({ folder: filePath, prefix: namePrefix }), outsideListing),
    'files.createEntry': method(obj({ project, relativeDir: relative, name: fileName, kind: oneOf(['file', 'dir'] as const), links }), entryResult),
    'files.renameEntry': method(obj({ project, relativePath: relative, newName: fileName, links }), entryResult),
    'files.deleteEntry': method(obj({ project, relativePath: relative, confirmed: identity, links }), deleteResult),
    'files.trash': method(obj({ path: filePath }), done),
    'files.isDirectory': method(obj({ target: filePath }), bool),
    'files.mtimes': method(obj({ folder: filePath, relativePaths: arr(relative, MAX_ITEMS) }), arr(maybe(num), MAX_ITEMS)),
    'files.browse': method(obj({ folder: filePath }), browseResult),
    'files.watch': method(obj({ watchId: runId, base: filePath, glob: nonEmpty(MAX_PATH_CHARS) }), done),
    'files.unwatch': method(obj({ watchId: runId }), done),
    'files.watchLimits': method(nothing, obj({ roots: arr(filePath, MAX_ITEMS), limit: either(int(0, 2 ** 32), nul) })),
    'files.walk': method(obj({ walkId: runId, project, relativePath: relative, links }), walkPage),
    'files.walkNext': method(obj({ walkId: runId }), walkPage),
    'files.walkEnd': method(obj({ walkId: runId }), done),
    'files.clashes': method(obj({ project, relativeDir: relative, names: arr(fileName, MAX_ITEMS), links }), clashesResult),
    'files.receiveFile': method(obj({ project, relativeDir: relative, name: fileName, stream: streamId, mode: int(0, 0o7777), mtimeMs: finite, replace: bool, size, links }), transferResult),
    'files.readFile': method(obj({ project, relativePath: relative, stream: streamId, links }), readResult),
    'files.readFileRange': method(obj({ project, relativePath: relative, stream: streamId, offset: rangeOffset, length: size, preview: opt(obj({ trusted: bool })) }), readRangeResult),
    'files.copy': method(obj({ from: project, relativePath: relative, to: project, toDir: relative, name: fileName, replace: bool, links }), transferResult),
    'files.move': method(obj({ from: project, relativePath: relative, to: project, toDir: relative, name: fileName, replace: bool, links }), moveResult),
    'files.makeFolder': method(obj({ project, relativeDir: relative, name: fileName, mode: opt(int(0, 0o7777)), links }), transferResult),
    'files.makeLink': method(obj({ project, relativeDir: relative, name: fileName, target: nonEmpty(MAX_PATH_CHARS), replace: bool, within: opt(relative), links }), transferResult),
    'files.verifyLink': method(obj({ project, relativePath: relative, within: relative, links }), transferResult),
    'files.removeFolder': method(obj({ project, relativePath: relative, confirmed: identity, links }), transferResult),
    'tree.list': method(obj({ project, relativeDir: relative, excludes: globs, links }), folderListing),
    'search.run': method(obj({ runId, cwd: filePath, match: args, pattern: str(MAX_PATH_CHARS), walk: obj({ ignore: walkIgnore, overrides: globs, followLinks: opt(okTrue) }) }), done),
    'search.kill': method(obj({ runId }), done),
    'quickOpen.list': method(obj({ runId, root: filePath, ignore: walkIgnore, followLinks: opt(okTrue), excludes: globs }), done),
    'quickOpen.kill': method(obj({ runId }), done),
    'format.resolve': method(obj({ root: filePath, file: filePath, untrusted: arr(filePath, MAX_ITEMS) }), formatResolution),
    'format.format': method(
      obj({ target: hostRoot, request: obj({ prettier: filePath, config: either(filePath, nul), file: filePath, text: str(MAX_EDITOR_TEXT_CHARS) }) }),
      hostOutcome,
    ),
    'format.retain': method(obj({ projectKeys: arr(key, MAX_ITEMS) }), done),
    'format.release': method(obj({ projectKey: key }), done),
    'format.running': method(obj({ projectKey: key }), bool),
    'terminals.detectProfiles': method(nothing, arr(profile, MAX_ITEMS)),
    'terminals.environment': method(obj({ locale: str(256) }), env),
    'terminals.injection': method(obj({ request: injectionRequest }), maybe(obj({ args, env }))),
    'terminals.linkKind': method(obj({ project, relativePath: relative, links }), either(oneOf(['file', 'folder'] as const), nul)),
    'terminals.list': method(nothing, arr(liveTerminal, MAX_ITEMS)),
    'terminals.endHost': method(obj({ hostPid }), obj({ ended: bool })),
    'terminals.windowsBuild': method(nothing, either(int(0, Number.MAX_SAFE_INTEGER), nul)),
  },
  events: {
    'terminals.post': obj({ request: terminalPost, projectKey: opt(key) }),
    'terminals.detach': obj({}) as Parser<Record<string, never>>,
  },
  mirrors: {},
  panelOps: {},
};

export const WORKSPACE_TO_CLIENT: Tables<WorkspaceToClient> = {
  requests: {
    'cli.request': method(CLI_RELAY, CLI_RELAY_ANSWER),
  },
  events: {
    'files.watchEvent': obj({ watchId: runId, kind: oneOf(['create', 'change', 'delete'] as const), path: filePath }),
    'files.watchLimit': obj({ root: filePath, limit: either(int(0, 2 ** 32), nul) }),
    'search.event': obj({ runId, event: rgEvent }),
    'search.dropped': obj({ runId }),
    'search.end': obj({ runId, end: searchEnd }),
    'quickOpen.files': obj({ runId, files: arr(relativeFile, WALK_BATCH_FILES, 1) }),
    'quickOpen.end': obj({ runId, error: opt(message) }),
    'terminals.message': obj({ message: hostMessage }),
    'terminals.responding': obj({ id: terminalId, hostPid, responding: bool }),
    'terminals.hostExit': obj({ code: exitCode, reason: either(message, nul), error: either(message, nul) }),
  },
  mirrors: {},
  panelOps: {},
};
