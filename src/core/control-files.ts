// The files that decide what the agent may do, or that hold sign-ins and Damocles' own state (docs/permissions.md "Control files").
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import type { ControlFileBlock, ControlFileKind, ControlFilePrompt } from '../shared/types/permissions';
import type { LocalizedText } from '../shared/localized-text';
import type { AppPaths } from '../platform/app-paths';
import { l } from './l10n';
import type * as Paths from './paths';
import type * as McpPaths from './pi-session/mcp/paths';
import type * as CheckpointPaths from './pi-session/checkpoints/resolver';
import type * as SessionLease from './pi-session/session-store/session-lease';
import { DAMOCLES_HOME_DIR, FOLDER_IDENTITIES_PATH, PROJECT_RELOCATIONS_PATH, SUBCALL_USAGE_LEDGER_PATH, THEMES_DIR, WORKTREES_ROOT_DIR, sshKeyFolderIn } from './paths';
import { canonicalPath, loopbackShare, namespaceWalk, openedForms, physicalPath, spelledPath, thisComputer, type PathNamespace, type PathOpener, type PathQueries, type RememberedReads } from './canonical-path';
import { placedReads } from './mapped-drives';
import type { ShareFolder } from './net-shares';
import { platform } from './platform-host';
import { personalConfigRoot } from './worktrees/personal-config';
import { REGISTRY_FILE } from './worktrees/registry';
import { permissionRuleSources } from './permission-handler/permission-settings';
import { projectHooksPath, userHooksPath } from './pi-session/hooks/config';
import {
  CLAUDE_DESKTOP_CONFIG_PATH,
  CLAUDE_GLOBAL_CONFIG_PATH,
  CODEX_CONFIG_PATH,
  DAMOCLES_MCP_CONFIG_PATH,
  PI_MCP_CONFIG_PATH,
  localMcpConfigPath,
  piProjectMcpConfigPath,
  workspaceMcpConfigPath,
} from './chat-panel/settings-manager/managers/mcp-config-import';
import { PI_AGENT_DIR } from './pi-session/agent-dir';
import { authFilePath } from './pi-session/auth-file';
import { legacySubagentsDirIn, piExtensionsDirIn, piPackageDirsIn, piModelsAppliedPathIn, piModelsAppliedRemotePathIn, piModelsPathIn, piModelsSidecarPathIn, piModelsStorePathIn, piProjectConfigDir, piSettingsPathIn, sessionLeaseDirIn, sessionsRootIn } from './pi-session/session-store/session-file-path';
import { MCP_METADATA_CACHE_DIR, MCP_NPX_CACHE_PATH, MCP_OAUTH_DIR, MCP_PACKAGES_DIR } from './pi-session/mcp/paths';
import { getCheckpointsBaseDir, getFolderReposBaseDir } from './pi-session/checkpoints/resolver';
import { legacyBaseDir as mcpOAuthFilesDir } from './pi-session/mcp/mcp-auth';
import { localProfileDir, remoteProfilesDir } from './browser/profile-dirs';
import { MEMORY_OUTBOX_DIR } from './memory/memory-outbox';
import { memoryDatabaseFiles } from './memory/database';
import { injectionDatabaseDir } from './memory/injection-database';
import { compassIndexRoot } from './compass/util';
import { initPiLoader, type PiCodingAgentModule } from './pi-session/pi-loader';
import { piBinDir } from './pi-session/pi-bin-dir';
import { DEFAULT_RUNTIME_DIR } from './voice/runtime-dir';
import { daemonTokenFiles, serverDirIn } from './server-folder';
import { npmConfigFiles } from './npm-config-files';

export type ControlClass = 'credential' | 'state' | 'authority';

export interface ControlEntry {
  /** Absolute, as its reader builds it. */
  readonly path: string;
  readonly class: ControlClass;
  /** `folder`: the entry and everything below it. `siblings`: the file and every name in its folder that starts with its name (SQLite's `-wal`, `-shm`, `-journal`, a writer's `.lock`). `file`: the file alone. */
  readonly extent: 'file' | 'siblings' | 'folder';
  readonly kind?: ControlFileKind;
  /** A model file: its blocked read shows the credential line, its blocked write the model line. */
  readonly model?: true;
  /** Paths below a folder entry that another entry classifies instead (the desktop's logs folder). */
  readonly except?: readonly string[];
}

export interface ControlMatch {
  readonly class: ControlClass;
  /** The entry's path. */
  readonly entry: string;
  /** The path that was classified, as the tool opens it. */
  readonly target: string;
  readonly kind?: ControlFileKind;
  readonly model?: true;
  /** `target` is a command's text, which names the file in a folder the check could not resolve. */
  readonly written?: true;
}

const CLASS_STRENGTH: Readonly<Record<ControlClass, number>> = { authority: 1, state: 2, credential: 3 };

/** The stricter of two matches; a credential beats state, which beats authority. */
export function stricterMatch(a: ControlMatch | undefined, b: ControlMatch | undefined): ControlMatch | undefined {
  if (a === undefined || b === undefined) return a ?? b;
  return CLASS_STRENGTH[b.class] > CLASS_STRENGTH[a.class] ? b : a;
}

type PathMark = ControlClass | 'ordinary';

// Every export of each path module, marked with its path's class or `ordinary`, so a new export fails the build until marked; a function that only joins its argument is ordinary.

export const PATHS_EXPORT_MARKS: { readonly [K in keyof typeof Paths]: PathMark } = {
  DAMOCLES_HOME_DIR: 'ordinary',
  DAMOCLES_PLANS_DIR: 'ordinary',
  DAMOCLES_EXPLORES_DIR: 'ordinary',
  DAMOCLES_DESIGNS_DIR: 'ordinary',
  DAMOCLES_USAGE_DIR: 'ordinary',
  SUBCALL_USAGE_LEDGER_PATH: 'state',
  USAGE_INDEX_DB_PATH: 'ordinary',
  SESSION_META_CACHE_DIR: 'ordinary',
  OPENAI_KEY_MOVED_MARKER_PATH: 'ordinary',
  PROVIDER_KEY_SWEEP_MARKER_PATH: 'ordinary',
  PROJECT_RELOCATIONS_PATH: 'state',
  FOLDER_IDENTITIES_PATH: 'state',
  RELOCATION_LOCK_DIR: 'ordinary',
  WORKTREES_ROOT_DIR: 'ordinary',
  THEMES_DIR: 'state',
  sshKeyFolderIn: 'credential',
  DAMOCLES_BROWSER_DOWNLOADS_DIR: 'ordinary',
  computePlanFilePath: 'ordinary',
  planFileStem: 'ordinary',
  planFileIdSuffix: 'ordinary',
  findSessionPlanFiles: 'ordinary',
  isPlanFilePath: 'ordinary',
  isFileBelow: 'ordinary',
  hasOtherHardLink: 'ordinary',
  workspaceHash: 'ordinary',
  getExploreSessionDir: 'ordinary',
};

export const MCP_PATHS_EXPORT_MARKS: { readonly [K in keyof typeof McpPaths]: PathMark } = {
  MCP_HOME_DIR: 'ordinary',
  MCP_METADATA_CACHE_DIR: 'state',
  MCP_OAUTH_DIR: 'credential',
  MCP_NPX_CACHE_PATH: 'state',
  MCP_PACKAGES_DIR: 'state',
};

export const CHECKPOINT_PATHS_EXPORT_MARKS: { readonly [K in keyof typeof CheckpointPaths]: PathMark } = {
  folderIdFor: 'ordinary',
  getCheckpointsBaseDir: 'state',
  GIT_DIR_MAX_LENGTH: 'ordinary',
  getWorkspaceCheckpointDir: 'state',
  getRepoDir: 'state',
  getFolderReposBaseDir: 'state',
  folderRepoIdOf: 'ordinary',
  folderRepoIdsOf: 'ordinary',
  folderRepoIdsIn: 'ordinary',
  isFolderId: 'ordinary',
  getFolderRepoDir: 'state',
  getGitDir: 'ordinary',
  getIndexPath: 'ordinary',
};

export const SESSION_LEASE_EXPORT_MARKS: { readonly [K in keyof typeof SessionLease]: PathMark } = {
  SESSION_LEASE_DIR: 'state',
  SESSION_LEASE_STALE_MS: 'ordinary',
  SESSION_LEASE_UPDATE_MS: 'ordinary',
  SESSION_RELEASE_REQUEST_TTL_MS: 'ordinary',
  sessionLeasePath: 'state',
  readSessionLeaseOwner: 'ordinary',
  writeSessionReleaseRequest: 'ordinary',
  withdrawSessionReleaseRequest: 'ordinary',
  sessionLeaseBlocker: 'ordinary',
  setEndedLeaseHolders: 'ordinary',
  isSessionHeldByPanelHere: 'ordinary',
  writeUnderSessionLease: 'ordinary',
  acquireSessionLease: 'ordinary',
  releaseSessionLease: 'ordinary',
  refreshSessionLeaseOwners: 'ordinary',
  sessionLeasesOf: 'ordinary',
};

function entry(p: string, cls: ControlClass, extent: ControlEntry['extent'], extra: Partial<ControlEntry> = {}): ControlEntry {
  return { path: path.resolve(p), class: cls, extent, ...extra };
}

/** Every control entry for a chat whose session folder is `cwd`, whatever the folder's trust: trusting it later makes its files count. */
export async function controlEntries(cwd: string): Promise<ControlEntry[]> {
  // a relayed call can reach the gate on a computer where no chat has loaded pi yet
  const pi = await initPiLoader();
  if (pi === null) throw new Error('pi could not be loaded, so the folder its shell tools put first on PATH is not known');
  const [daemonTokens, npmConfig] = await Promise.all([daemonTokenFiles(homedir()), npmConfigFiles()]);
  const machine = machineEntries(pi, daemonTokens, npmConfig);
  // a folder holding several authority files prompts with the first one's kind, in this order
  return [...machine, ...folderEntries(cwd)].sort((a, b) => kindRank(a) - kindRank(b));
}

const KIND_ORDER: readonly ControlFileKind[] = ['permissionRules', 'hooks', 'mcp', 'piSettings', 'piExtensions'];

function kindRank(entry: ControlEntry): number {
  return entry.kind === undefined ? -1 : KIND_ORDER.indexOf(entry.kind);
}

/** The entries that do not depend on the chat's folder; `daemonTokens` from `daemonTokenFiles`, `npmConfig` from `npmConfigFiles`. */
function machineEntries(pi: PiCodingAgentModule, daemonTokens: readonly string[], npmConfig: readonly string[]): ControlEntry[] {
  const paths = platform().paths;
  const privateData = paths.privateData;
  const home = homedir();
  return [
    entry(authFilePath(PI_AGENT_DIR), 'credential', 'siblings'),
    entry(piModelsPathIn(PI_AGENT_DIR), 'credential', 'siblings', { model: true }),
    entry(piModelsAppliedPathIn(PI_AGENT_DIR), 'credential', 'siblings', { model: true }),
    entry(piModelsAppliedRemotePathIn(PI_AGENT_DIR), 'credential', 'siblings', { model: true }),
    entry(piModelsSidecarPathIn(PI_AGENT_DIR), 'credential', 'siblings', { model: true }),
    entry(sshKeyFolderIn(DAMOCLES_HOME_DIR), 'credential', 'folder'),
    entry(MCP_OAUTH_DIR, 'credential', 'folder'),
    entry(mcpOAuthFilesDir(), 'credential', 'folder'),
    entry(localProfileDir(), 'credential', 'folder'),
    entry(remoteProfilesDir(), 'credential', 'folder'),
    ...(privateData === undefined ? [] : [
      entry(privateData.folder, 'credential', 'folder', { except: [path.resolve(privateData.logs)] }),
      entry(privateData.logs, 'state', 'folder'),
    ]),
    ...(paths.credentialStores ?? []).map((store) => entry(store, 'credential', 'siblings')),
    ...daemonTokens.map((file) => entry(file, 'credential', 'file')),
    // npm's config picks the registry the MCP installs come from and holds its tokens
    ...npmConfig.map((file) => entry(file, 'credential', 'siblings')),
    entry(path.join(WORKTREES_ROOT_DIR, REGISTRY_FILE), 'state', 'siblings'),
    entry(PROJECT_RELOCATIONS_PATH, 'state', 'siblings'),
    entry(FOLDER_IDENTITIES_PATH, 'state', 'siblings'),
    entry(SUBCALL_USAGE_LEDGER_PATH, 'state', 'siblings'),
    entry(THEMES_DIR, 'state', 'folder'),
    // the npx cache names the program an MCP server starts, and the packages folder holds it
    entry(MCP_NPX_CACHE_PATH, 'state', 'siblings'),
    entry(MCP_PACKAGES_DIR, 'state', 'folder'),
    entry(MCP_METADATA_CACHE_DIR, 'state', 'folder'),
    entry(getCheckpointsBaseDir(), 'state', 'folder'),
    entry(getFolderReposBaseDir(), 'state', 'folder'),
    entry(sessionLeaseDirIn(DAMOCLES_HOME_DIR), 'state', 'folder'),
    entry(legacySubagentsDirIn(DAMOCLES_HOME_DIR), 'state', 'folder'),
    entry(MEMORY_OUTBOX_DIR, 'state', 'folder'),
    ...memoryDatabaseFiles().map((file) => entry(file, 'state', 'siblings')),
    entry(injectionDatabaseDir(), 'state', 'folder'),
    entry(compassIndexRoot(), 'state', 'folder'),
    entry(sessionsRootIn(PI_AGENT_DIR), 'state', 'folder'),
    entry(piModelsStorePathIn(PI_AGENT_DIR), 'state', 'siblings'),
    // folders the shell tools or Damocles run programs from: a program written there runs with no prompt
    entry(piBinDir(pi), 'state', 'folder'),
    entry(DEFAULT_RUNTIME_DIR, 'state', 'folder'),
    entry(serverDirIn(home), 'state', 'folder'),
    ...(paths.programFolders ?? []).map((folder) => entry(folder, 'state', 'folder')),
    entry(userHooksPath(), 'authority', 'siblings', { kind: 'hooks' }),
    ...[DAMOCLES_MCP_CONFIG_PATH, CLAUDE_GLOBAL_CONFIG_PATH, CLAUDE_DESKTOP_CONFIG_PATH, CODEX_CONFIG_PATH, PI_MCP_CONFIG_PATH].map((file) => entry(file, 'authority', 'siblings', { kind: 'mcp' })),
    entry(piSettingsPathIn(PI_AGENT_DIR), 'authority', 'siblings', { kind: 'piSettings' }),
    entry(piExtensionsDirIn(PI_AGENT_DIR), 'authority', 'folder', { kind: 'piExtensions' }),
    ...piPackageDirsIn(PI_AGENT_DIR).map((dir) => entry(dir, 'authority', 'folder', { kind: 'piExtensions' })),
  ];
}

/** The entries the readers find through a chat's folder; those below it are also matched by name in every other folder (`controlNames`). */
function folderEntries(cwd: string): ControlEntry[] {
  const projectPi = piProjectConfigDir(cwd);
  const personal = personalConfigRoot(cwd);
  return [
    ...permissionRuleSources({ path: cwd, personalFiles: true }).map((source) => entry(source.file, 'authority', 'siblings', { kind: 'permissionRules' })),
    ...(platform().paths.hostPermissionSettings?.(cwd) ?? []).map((file) => entry(file, 'authority', 'folder', { kind: 'permissionRules' })),
    ...[projectHooksPath(cwd), projectHooksPath(personal)].map((file) => entry(file, 'authority', 'siblings', { kind: 'hooks' })),
    ...[workspaceMcpConfigPath(cwd), piProjectMcpConfigPath(cwd), localMcpConfigPath(cwd)].map((file) => entry(file, 'authority', 'siblings', { kind: 'mcp' })),
    entry(piSettingsPathIn(projectPi), 'authority', 'siblings', { kind: 'piSettings' }),
    entry(piExtensionsDirIn(projectPi), 'authority', 'folder', { kind: 'piExtensions' }),
    ...piPackageDirsIn(projectPi).map((dir) => entry(dir, 'authority', 'folder', { kind: 'piExtensions' })),
  ];
}

/** A project-level control file by its path below its project, which matches below any folder. */
export interface ControlName {
  /** The entry, its `path` relative to the project. */
  readonly entry: ControlEntry;
  /** The relative path's segments as `compareKey` compares them. */
  readonly segments: readonly string[];
}

// A folder no reader knows, so the entries the readers give below it are exactly the project-level ones.
const NAME_PROBE = path.resolve(path.sep, 'damocles-control-name-probe');

// The readers give the same names for the same host paths, which `hostPermissionSettings` adds to.
const namesByHost = new WeakMap<AppPaths, readonly ControlName[]>();

/** Each project-level control file a reader reads, relative to its project (`.damocles/hooks.json`), from the same readers as `folderEntries`. */
export function controlNames(): readonly ControlName[] {
  const hostPaths = platform().paths;
  const known = namesByHost.get(hostPaths);
  if (known !== undefined) return known;
  const names = new Map<string, ControlName>();
  for (const found of folderEntries(NAME_PROBE)) {
    const relative = path.relative(NAME_PROBE, found.path);
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) continue;
    const segments = keySegments(relative);
    names.set(`${found.kind}:${found.extent}:${segments.join('/')}`, { entry: { ...found, path: relative }, segments });
  }
  const found = [...names.values()];
  namesByHost.set(hostPaths, found);
  return found;
}

// win32 and darwin's default volumes compare names without case
const CASELESS = process.platform === 'win32' || process.platform === 'darwin';

/** The file of a path on win32: an NTFS stream suffix (`auth.json::$DATA`) names a stream of that same file. Its Win32-rewritten form is another path (`ControlIndex.forms`). */
function openedForm(written: string, queries: PathQueries): string {
  if (process.platform !== 'win32') return written;
  const target = localDriveSpelling(written, queries);
  const { root } = path.win32.parse(target);
  return path.win32.join(root, ...target.slice(root.length).split(/[\\/]/).map(streamless));
}

/** One segment without its NTFS stream suffix. */
function streamless(segment: string): string {
  return segment.includes(':') ? segment.slice(0, segment.indexOf(':')) : segment;
}

/** One segment of a text that may not be a path: no stream suffix and no trailing dots and spaces, more than Win32 drops. */
function openedSegment(segment: string): string {
  if (process.platform !== 'win32' || segment === '.' || segment === '..') return segment;
  const plain = streamless(segment);
  const stripped = plain.replace(/[. ]+$/, '');
  return stripped === '' ? plain : stripped;
}

/** Whether `segments` (compare keys) hold `name` from `at`: the name's folders, then its last segment as its extent reads it. */
function nameAt(name: ControlName, segments: readonly string[], at: number): boolean {
  const want = name.segments;
  if (at + want.length > segments.length) return false;
  for (let k = 0; k < want.length - 1; k++) if (segments[at + k] !== want[k]) return false;
  const last = segments[at + want.length - 1]!;
  if (name.entry.extent === 'siblings') return last.startsWith(want[want.length - 1]!);
  return last === want[want.length - 1] && (name.entry.extent === 'folder' || at + want.length === segments.length);
}

/** The end of the first place `segments` hold `name`, or -1. */
function nameEnd(name: ControlName, segments: readonly string[]): number {
  for (let at = 0; at < segments.length; at++) if (nameAt(name, segments, at)) return at + name.segments.length;
  return -1;
}

/** How many of `name`'s leading folders a folder's `segments` end in, short of the whole name; 0 for none. */
function leadingFoldersHeld(name: ControlName, segments: readonly string[]): number {
  for (let held = 1; held < name.segments.length && held <= segments.length; held++) {
    if (segments.slice(-held).every((segment, k) => segment === name.segments[k])) return held;
  }
  return 0;
}

/** A text's segments as `nameAt` compares them; `.` and empty segments dropped. */
function keySegments(text: string): string[] {
  return text.split(/[\\/]/).filter((segment) => segment !== '' && segment !== '.').map((segment) => compareKey(openedSegment(segment)));
}

const ADMIN_SHARE = /^\\\\(?:[?.]\\UNC\\)?([^\\]+)\\([A-Za-z])\$(\\.*)?$/i;
const GLOBALROOT_VOLUME = /^\\\\[?.]\\GLOBALROOT(\\Device\\[^\\]+)(\\.*)?$/i;

/** A local file `localDrivePath` leaves as a share or device path: loopback, 127/8 or FQDN admin shares, `\\?\GLOBALROOT\Device\HarddiskVolumeN`. */
function localDriveSpelling(target: string, queries: PathQueries): string {
  const share = ADMIN_SHARE.exec(target);
  if (share !== null) return thisComputer(share[1]!) ? `${share[2]!.toUpperCase()}:${share[3] ?? '\\'}` : target;
  const volume = GLOBALROOT_VOLUME.exec(target);
  if (volume === null) return target;
  for (let code = 'A'.charCodeAt(0); code <= 'Z'.charCodeAt(0); code++) {
    const drive = `${String.fromCharCode(code)}:`;
    if (queries.dosDevice(drive)?.toLowerCase() === volume[1]!.toLowerCase()) return `${drive}${volume[2] ?? '\\'}`;
  }
  return target;
}

function compareKey(p: string): string {
  return CASELESS ? p.toLowerCase() : p;
}

/** Whether `target` is `parent` or below it; both compare keys of absolute paths as the path functions give them, so with no `.` or `..` segment. */
function atOrBelow(target: string, parent: string): boolean {
  return target === parent || (target.startsWith(parent) && (parent.endsWith(path.sep) || target[parent.length] === path.sep));
}

function strictlyBelow(target: string, parent: string): boolean {
  return target !== parent && atOrBelow(target, parent);
}

interface IndexedEntry {
  readonly entry: ControlEntry;
  /** Its spelled and canonical forms, as the file system spells them. */
  readonly spellings: readonly string[];
  readonly keys: readonly string[];
  /** A `siblings` entry's folder key and name for each of its keys, and where a name below the folder starts. */
  readonly besides: ReadonlyArray<{ readonly folder: string; readonly name: string; readonly below: number }>;
  readonly except: readonly string[];
  /** Device and inode of an existing file entry, which a hard link elsewhere shares. */
  readonly identity?: string;
}

/** How `ControlIndex.load` reads. `targets` reads the paths a call names, which may be any server's; never read those with `entries`. */
export interface ControlIndexReads {
  /** By default `entries.queries`. */
  readonly targets?: PathQueries;
  /** By default `placedReads()`, whose settle reads off the host thread. */
  readonly entries?: RememberedReads;
}

type BelowEntries = ReadonlyArray<{ readonly entry: ControlEntry; readonly relative: string }>;

/** What one run of a verdict worked out from its reads, which answer the same throughout the run, guesses included (`ControlIndex.reading`). */
interface RunMemo {
  /** Each folder `spelledPath` spelled out, by its path as written. */
  readonly walked: Map<string, string>;
  readonly forms: Readonly<Record<PathOpener, Map<string, readonly string[]>>>;
  readonly canonical: Map<string, string>;
  readonly spellings: Map<string, string[]>;
  readonly classified: Map<string, ControlMatch | undefined>;
  readonly below: Map<string, BelowEntries>;
}

/** The control entries of one decision, each in its spelled and canonical forms, read once. */
export class ControlIndex {
  private readonly known: readonly IndexedEntry[];
  /** The compare key of every folder an entry key lies strictly below. */
  private readonly holders: ReadonlySet<string>;
  private readonly names: readonly ControlName[] = controlNames();
  private readonly queries: PathQueries;
  // only a run's index keeps what it worked out, since a settle runs the same reads as guesses first and as answers later
  private readonly memo: RunMemo | undefined;

  private constructor(known: readonly IndexedEntry[], queries: PathQueries, holders?: ReadonlySet<string>, memo?: RunMemo) {
    this.known = known;
    this.queries = queries;
    this.holders = holders ?? holdersOf(known);
    this.memo = memo;
  }

  /** This index reading a call's paths, and Windows' placement of its shares, with `targets`, its entries kept; take one per run of the verdict, never across runs. */
  reading(targets: PathQueries): ControlIndex {
    return new ControlIndex(this.known, targets, this.holders, { walked: new Map(), forms: { node: new Map(), win32: new Map() }, canonical: new Map(), spellings: new Map(), classified: new Map(), below: new Map() });
  }

  /** The index of a chat whose session folder is `cwd`, its entries read through `reads.entries`' settle, so none on the host thread by default. */
  static async load(cwd: string, reads: ControlIndexReads = {}): Promise<ControlIndex> {
    const entries = reads.entries ?? placedReads();
    // `settle` makes one read per run, about twenty runs for each entry's walk from its root
    const known = await entries.settleInWaves((await controlEntries(cwd)).map((entry) => (queries: PathQueries) => indexedEntry(entry, queries)));
    return new ControlIndex(known, reads.targets ?? entries.queries);
  }

  /** The folder share `share` of this computer holds, one answer per share for the whole decision (`PathQueries.shareFolder`). */
  private shares(share: string): ShareFolder {
    return this.queries.shareFolder(share.toLowerCase());
  }

  /** `p` resolved through its links with this index's reads, which never touch a path off this computer's drives that the caller kept them from. */
  canonical(p: string): string {
    const known = this.memo?.canonical.get(p);
    if (known !== undefined) return known;
    const found = canonicalPath(p, this.queries);
    this.memo?.canonical.set(p, found);
    return found;
  }

  /** The entries this index compares against. */
  entries(): readonly ControlEntry[] {
    return this.known.map((indexed) => indexed.entry);
  }

  /** Each credential entry's path as spelled and as it resolves. */
  credentialSpellings(): string[] {
    return this.known.filter((indexed) => indexed.entry.class === 'credential').flatMap((indexed) => indexed.spellings);
  }

  /** `p` as spelled (8.3 names, stored case, no `\\?\`, a loopback share as its folder) and as it resolves through links. */
  private spellings(p: string): string[] {
    const known = this.memo?.spellings.get(p);
    if (known !== undefined) return known;
    const found = spellingsOf(this.placed(p), this.queries, this.memo?.walked, (opened) => this.canonical(opened));
    this.memo?.spellings.set(p, found);
    return found;
  }

  /** `p`, or on a share of this computer that Windows places, the same file in the share's folder. */
  private placed(p: string): string {
    const share = loopbackShare(p);
    const folder = share === undefined ? undefined : this.shares(share.share);
    return folder !== undefined && 'folder' in folder ? path.join(folder.folder, share!.below) : p;
  }

  /**
   * `p` (absolute) with `..` read as text, on win32 also as `opener` may open it (`openedForms`), and on POSIX also as the kernel
   * walks it through links (`physicalPath`).
   */
  forms(p: string, opener: PathOpener = 'win32'): readonly string[] {
    const memo = this.memo?.forms[opener];
    const known = memo?.get(p);
    if (known !== undefined) return known;
    const found = this.formsUnremembered(p, opener);
    memo?.set(p, found);
    return found;
  }

  /** `p`, a path of `namespace` with `..` kept, as its runtime walks it through links (`namespaceWalk`), read with this index's reads. */
  physical(p: string, namespace: PathNamespace): string | undefined {
    return namespaceWalk(p, this.queries, namespace);
  }

  private formsUnremembered(p: string, opener: PathOpener): string[] {
    if (process.platform === 'win32') return [...new Set(openedForms(p, opener).map((form) => path.resolve(form)))];
    const lexical = path.resolve(p);
    if (!p.split('/').includes('..')) return [lexical];
    return [...new Set([lexical, physicalPath(p, this.queries)])];
  }

  /** The project-level control files, matched by name below any folder. */
  projectNames(): readonly ControlName[] {
    return this.names;
  }

  /** Whether `p` exists, read with this index's reads. */
  exists(p: string): boolean {
    return this.queries.lstat(p) !== null;
  }

  /** Whether `p` resolves through its links to a regular file, read with this index's reads. */
  isFile(p: string): boolean {
    return this.queries.lstat(this.canonical(p))?.isFile() === true;
  }

  /** Whether `p` resolves through its links to a folder, read with this index's reads. */
  isFolder(p: string): boolean {
    return this.queries.lstat(this.canonical(p))?.isDirectory() === true;
  }

  /** The text of regular file `p` (`PathQueries.readText`), read with this index's reads. */
  text(p: string): string | null {
    return this.queries.readText(p);
  }

  /** The strictest class of `target` (absolute, `..` kept as written) in each form `opener` may open, or undefined for an ordinary path. */
  classify(target: string, opener: PathOpener = 'win32'): ControlMatch | undefined {
    let found: ControlMatch | undefined;
    for (const form of this.forms(target, opener)) found = stricterMatch(found, this.classifyResolved(form));
    return found;
  }

  private classifyResolved(resolved: string): ControlMatch | undefined {
    const memo = this.memo?.classified;
    if (memo?.has(resolved)) return memo.get(resolved);
    const found = this.classifyUnremembered(resolved);
    memo?.set(resolved, found);
    return found;
  }

  private classifyUnremembered(resolved: string): ControlMatch | undefined {
    // a share Windows cannot place may hold any folder, so a credential's trailing segments below it name that credential
    const share = loopbackShare(resolved);
    const unplaced = share !== undefined && 'failed' in this.shares(share.share) ? this.credentialTail(share.below, resolved) : undefined;
    const spellings = this.spellings(resolved);
    const keys = [...new Set(spellings.map(compareKey))];
    let found = unplaced;
    for (const indexed of this.known) {
      if (!keys.some((key) => this.covers(indexed, key))) continue;
      found = stricterMatch(found, matchOf(indexed.entry, resolved));
    }
    for (const spelling of spellings) found = stricterMatch(found, this.byName(spelling, resolved));
    const linked = this.hardLinked(this.placed(resolved));
    return linked === undefined ? found : stricterMatch(found, linked);
  }

  /** The credential whose path ends in the leading segments of `below`, so `below` is it or lies below it. */
  private credentialTail(below: string, target: string): ControlMatch | undefined {
    const segments = keySegments(below);
    const found = this.known.find((indexed) => indexed.entry.class === 'credential' && indexed.keys.some((key) => endsInLeading(indexed.entry, key, segments)));
    return found === undefined ? undefined : matchOf(found.entry, target);
  }

  /** The project-level control file `spelling` is or lies below, whatever folder holds it. */
  private byName(spelling: string, target: string): ControlMatch | undefined {
    const { root } = path.parse(spelling);
    const written = spelling.slice(root.length).split(/[\\/]/).filter((segment) => segment !== '');
    const segments = written.map((segment) => compareKey(segment));
    for (const name of this.names) {
      const end = nameEnd(name, segments);
      if (end >= 0) return matchOf({ ...name.entry, path: path.join(root, ...written.slice(0, end)) }, target);
    }
    return undefined;
  }

  /** The project-level control file a text spells out by name (`$D/.damocles/hooks.json`), wherever its folder is; its prompt shows `shown`. */
  nameInText(text: string, shown: string = text): ControlMatch | undefined {
    const segments = keySegments(text);
    for (const name of this.names) {
      if (nameEnd(name, segments) >= 0) return { ...matchOf({ ...name.entry, path: shown }, shown), written: true };
    }
    return undefined;
  }

  /** Whether a relative text starts or holds a project-level control file's path, so any folder it is resolved in may hold one (`.pi`, `.claude/x`). */
  startsName(text: string): boolean {
    const segments = keySegments(text).filter((segment) => segment !== '..');
    return this.names.some((name) => segments.some((_, at) => {
      const rest = segments.slice(at);
      if (rest.length >= name.segments.length) return nameAt(name, rest, 0);
      return rest.every((segment, k) => segment === name.segments[k]);
    }));
  }

  private covers(indexed: IndexedEntry, key: string): boolean {
    if (indexed.except.some((except) => atOrBelow(key, except))) return false;
    if (indexed.entry.extent === 'folder') return indexed.keys.some((entryKey) => atOrBelow(key, entryKey));
    if (indexed.entry.extent === 'file') return indexed.keys.includes(key);
    // the file itself, a name beside it that starts with its name, or anything below either; a name holds no separator, so the
    // first segment below the folder starts with it exactly when the rest does
    return indexed.besides.some(({ folder, name, below }) => strictlyBelow(key, folder) && key.startsWith(name, below));
  }

  /** The entry an existing file with more than one hard link shares its content with; no path comparison sees that. */
  private hardLinked(target: string): ControlMatch | undefined {
    const canonical = this.canonical(target);
    // the exact identity is read only for a file with another name, which few paths are
    const plain = this.queries.lstat(canonical);
    if (plain === null || !plain.isFile() || plain.nlink <= 1) return undefined;
    const stats = this.queries.lstatBigint(canonical);
    if (stats === null || !stats.isFile() || stats.nlink <= 1n) return undefined;
    const identity = identityOf(stats);
    let found: ControlMatch | undefined;
    for (const indexed of this.known) {
      if (indexed.identity === identity) found = stricterMatch(found, matchOf(indexed.entry, target));
    }
    return found;
  }

  /** Device and inode of each existing credential file, which a hard link anywhere shares. */
  credentialIdentities(): ReadonlySet<string> {
    return new Set(this.known.flatMap((indexed) => (indexed.entry.class === 'credential' && indexed.identity !== undefined ? [indexed.identity] : [])));
  }

  /** For a folder on a loopback share Windows cannot place, whether a path below it, relative to it, is a credential by its trailing segments (`classify`). */
  unplacedCredentials(folder: string): ((relative: string) => boolean) | undefined {
    const share = loopbackShare(folder);
    if (share === undefined || !('failed' in this.shares(share.share))) return undefined;
    return (relative) => this.credentialTail(path.join(share.below, relative), folder) !== undefined;
  }

  /** The entries strictly below `folder` (absolute) in each form `opener` may open, each as it lies under that form's spelling, for a search rooted there to leave out. */
  below(folder: string, cls?: ControlClass, opener: PathOpener = 'win32'): BelowEntries {
    const key = `${cls ?? ''}\0${opener}\0${folder}`;
    const known = this.memo?.below.get(key);
    if (known !== undefined) return known;
    const found = this.belowUnremembered(folder, cls, opener);
    this.memo?.below.set(key, found);
    return found;
  }

  private belowUnremembered(folder: string, cls: ControlClass | undefined, opener: PathOpener): BelowEntries {
    const roots = [...new Set(this.forms(folder, opener).flatMap((form) => this.spellings(form)))];
    const rootKeys = roots.map(compareKey);
    const found: { entry: ControlEntry; relative: string }[] = [];
    // a root ending in a separator (a drive's) is no `dirname` of a key, so it is compared with every entry
    const holds = rootKeys.some((key) => key.endsWith(path.sep) || this.holders.has(key));
    for (const indexed of holds ? this.known : []) {
      if (cls !== undefined && indexed.entry.class !== cls) continue;
      for (const [k, root] of roots.entries()) {
        const at = indexed.keys.findIndex((entryKey) => strictlyBelow(entryKey, rootKeys[k]!));
        if (at < 0) continue;
        // the entry's spelling keeps the file system's case, which a walk's case-sensitive overrides must match
        found.push({ entry: indexed.entry, relative: relativeBelow(root, indexed.spellings[at]!) });
        break;
      }
    }
    if (cls === undefined || cls === 'authority') found.push(...this.namesBelow(roots));
    return found;
  }

  /** The project-level control files below a folder whose path ends in the first folders of their name (`x/.damocles` holds `hooks.json`). */
  private namesBelow(roots: readonly string[]): { entry: ControlEntry; relative: string }[] {
    const found: { entry: ControlEntry; relative: string }[] = [];
    const rootSegments = roots.map(keySegments);
    for (const name of this.names) {
      for (const [k, root] of roots.entries()) {
        const held = leadingFoldersHeld(name, rootSegments[k]!);
        if (held === 0) continue;
        const relative = path.join(...name.entry.path.split(path.sep).slice(held));
        found.push({ entry: { ...name.entry, path: path.join(root, relative) }, relative });
        break;
      }
    }
    return found;
  }
}

/** Every folder above an entry's key, as `dirname` gives it, so a key lies strictly below a root that ends in no separator only if the root is one. */
function holdersOf(known: readonly IndexedEntry[]): Set<string> {
  const holders = new Set<string>();
  for (const indexed of known) {
    for (const key of indexed.keys) {
      for (let folder = path.dirname(key); !holders.has(folder); folder = path.dirname(folder)) {
        holders.add(folder);
        if (path.dirname(folder) === folder) break;
      }
    }
  }
  return holders;
}

/** `target` relative to `root`, which it lies below once both are compared without the case the file system ignores. */
function relativeBelow(root: string, target: string): string {
  return target.slice(root.length).replace(/^[\\/]+/, '');
}

/** `p` as the file system spells it, without following links and following them. */
function spellingsOf(p: string, queries: PathQueries, walked?: Map<string, string>, canonical = (opened: string) => canonicalPath(opened, queries)): string[] {
  const opened = openedForm(path.resolve(p), queries);
  return [...new Set([spelledPath(opened, queries, walked), canonical(opened)])];
}

function indexedEntry(entry: ControlEntry, queries: PathQueries): IndexedEntry {
  const spellings = spellingsOf(entry.path, queries);
  const keys = spellings.map(compareKey);
  return {
    entry,
    spellings,
    keys,
    besides: entry.extent !== 'siblings' ? [] : keys.map((key) => {
      const folder = path.dirname(key);
      return { folder, name: path.basename(key), below: folder.endsWith(path.sep) ? folder.length : folder.length + 1 };
    }),
    except: (entry.except ?? []).flatMap((p) => spellingsOf(p, queries).map(compareKey)),
    ...(entry.extent !== 'folder' ? fileIdentity(canonicalPath(entry.path, queries), queries) : {}),
  };
}

function fileIdentity(canonical: string, queries: PathQueries): { identity?: string } {
  const stats = queries.lstatBigint(canonical);
  return stats?.isFile() ? { identity: identityOf(stats) } : {};
}

function identityOf(stats: { readonly dev: bigint; readonly ino: bigint }): string {
  return `${stats.dev}:${stats.ino}`;
}

/** Whether entry key `key` ends in the first segments of `segments`, so the path they spell is the entry or lies below it. */
function endsInLeading(entry: ControlEntry, key: string, segments: readonly string[]): boolean {
  const own = key.split(/[\\/]/).filter((segment) => segment !== '');
  for (let held = Math.min(own.length, segments.length); held >= 1; held--) {
    const tail = own.slice(-held);
    if (!tail.slice(0, -1).every((segment, at) => segment === segments[at])) continue;
    const last = segments[held - 1]!;
    const name = tail[held - 1]!;
    if (entry.extent === 'siblings' ? last.startsWith(name) : last === name && (entry.extent === 'folder' || held === segments.length)) return true;
  }
  return false;
}

function matchOf(entry: ControlEntry, target: string): ControlMatch {
  return { class: entry.class, entry: entry.path, target, ...(entry.kind ? { kind: entry.kind } : {}), ...(entry.model ? { model: true as const } : {}) };
}

/** What a search rooted at `root` leaves out: walk overrides naming each credential entry below it, and tests of a file the search found. */
export interface CredentialExclusions {
  /** `!/<path>` overrides, relative to the root with `/`; they go after the search's own globs, since the last matching override wins. */
  readonly overrides: readonly string[];
  /** Whether a path the walk listed below the root, relative to it, is or lies below a credential entry in any form it opens as (`openedForms`); string work alone. */
  covers(relative: string): boolean;
  /** Whether a file the search found, in any form it opens as, shares a credential file's content through a hard link; a file whose identity cannot be read counts. */
  hardLinked(file: string): Promise<boolean>;
}

/**
 * The credential entries below `root` as a search of a chat in `cwd` leaves them out, from one index read off the host thread. The walk
 * lists no link, so a listed path lies below the root as spelled.
 */
export async function credentialExclusions(root: string, cwd: string): Promise<CredentialExclusions> {
  const reads = placedReads();
  const index = await ControlIndex.load(cwd, { entries: reads });
  const { found, unplaced } = await reads.settle(() => ({ found: index.below(root, 'credential'), unplaced: index.unplacedCredentials(root) }));
  const below = found.map(({ entry, relative }) => ({ relative: relative.split(path.sep).join('/'), siblings: entry.extent === 'siblings' }));
  // anchored at the root: a glob with no `/` in it matches at any depth
  const overrides = below.flatMap(({ relative, siblings }) => {
    const glob = escapeGlob(relative);
    return siblings ? [`!/${glob}*`, `!/${glob}*/**`] : [`!/${glob}`, `!/${glob}/**`];
  });
  const coversForm = (listed: string): boolean => {
    const relative = compareKey(listed.split(path.sep).join('/'));
    return unplaced?.(listed) === true || below.some((excluded) => {
      const key = compareKey(excluded.relative);
      if (relative === key || relative.startsWith(`${key}/`)) return true;
      if (!excluded.siblings) return false;
      const folder = path.posix.dirname(key);
      const inFolder = folder === '.' ? relative : relative.startsWith(`${folder}/`) ? relative.slice(folder.length + 1) : undefined;
      return inFolder !== undefined && inFolder.split('/')[0]!.startsWith(path.posix.basename(key));
    });
  };
  const covers = (listed: string): boolean => openedForms(listed).some(coversForm);
  const identities = index.credentialIdentities();
  const hardLinked = async (file: string): Promise<boolean> => {
    if (identities.size === 0) return false;
    const linked = await Promise.all(openedForms(file).map(async (form) => {
      try {
        // through a link, as rg reads a file named on its command line; the walk lists none
        const stats = await stat(form, { bigint: true });
        return stats.nlink > 1n && identities.has(identityOf(stats));
      } catch {
        return true;
      }
    }));
    return linked.includes(true);
  };
  return { overrides, covers, hardLinked };
}

/** A path as a glob that matches it alone: each glob character as a one-character class. A `!` past a line's start is literal, and `[!]` would open a negated class. */
function escapeGlob(text: string): string {
  return text.replace(/[[\]*?{}\\]/g, (char) => `[${char}]`);
}

const CREDENTIAL_REASON = 'This file holds your sign-ins and keys, so Damocles never lets the agent read or change it.';
const MODEL_REASON = "The agent can't change your models. Change them in Settings.";
const STATE_REASON = "This is Damocles' own data, which only Damocles changes.";

/**
 * The blocked tool card's data: a read of a model file shows the credential line, a write of one the model line. `command` and
 * `call`: a shell command or another tool that may read or write the file, which blocks state it may only read.
 */
export function controlFileBlock(match: ControlMatch, access: 'read' | 'write' | 'command' | 'call'): ControlFileBlock {
  if (match.class === 'state') {
    if (access === 'command') return { kind: 'state', reason: l("Damocles could not tell that this command only reads Damocles' own data, which only Damocles changes.") };
    if (access === 'call') return { kind: 'state', reason: l("Damocles could not tell that this call only reads Damocles' own data, which only Damocles changes.") };
    return { kind: 'state', reason: l(STATE_REASON) };
  }
  if (match.model && access !== 'read') return { kind: 'model', reason: l(MODEL_REASON) };
  return { kind: 'credential', reason: l(CREDENTIAL_REASON) };
}

function fileCardReason(kind: ControlFileKind): LocalizedText {
  switch (kind) {
    case 'permissionRules': return l('This file decides what the agent may do without asking you.');
    case 'hooks': return l('This file holds commands that run on their own each time the agent uses a tool.');
    case 'mcp': return l('Each entry in this file is a program that starts on this computer and gives the agent new tools.');
    case 'piSettings': return l("This file holds pi's settings, including a command that runs before every shell command and the packages pi loads.");
    case 'piExtensions': return l('Files in this folder are code that pi loads and runs each time it starts.');
  }
}

function shellCardReason(kind: ControlFileKind): LocalizedText {
  switch (kind) {
    case 'permissionRules': return l('This command writes to a file of rules that decide what the agent may do without asking you.');
    case 'hooks': return l('This command writes to a file of commands that run on their own each time the agent uses a tool.');
    case 'mcp': return l('This command writes to a file of programs that start on this computer and give the agent new tools.');
    case 'piSettings': return l("This command writes to a file of pi's settings, including a command that runs before every shell command and the packages pi loads.");
    case 'piExtensions': return l('This command writes to a file of code that pi loads and runs each time it starts.');
  }
}

/** The prompt of a write to an authority file; `shell` picks the shell card's wording. */
export function controlFilePrompt(match: ControlMatch, shell: boolean): ControlFilePrompt {
  const kind = match.kind;
  if (kind === undefined) throw new Error(`${match.entry} is no authority file, so no prompt describes a write to it`);
  const reason = shell ? shellCardReason(kind) : fileCardReason(kind);
  return { kind, path: match.target, reason: match.written ? l('{0} The path is shown as the command writes it, since Damocles could not tell which folder it names.', reason) : reason };
}

/** The line a control-file prompt shows once the user said yes: the next change asks again. */
export function controlFileApprovedStatus(shell: boolean): LocalizedText {
  return shell ? l('You allowed this command. The next change to this file asks again.') : l('You allowed this edit. The next change to this file asks again.');
}
