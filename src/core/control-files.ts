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
import { DAMOCLES_ARTIFACTS_DIR, DAMOCLES_DESIGNS_DIR, DAMOCLES_HOME_DIR, FOLDER_IDENTITIES_PATH, PROJECT_RELOCATIONS_PATH, SUBCALL_USAGE_LEDGER_PATH, THEMES_DIR, WORKTREES_ROOT_DIR, sshKeyFolderIn } from './paths';
import { canonicalPath, namespaceWalk, openedForms, physicalPath, placementThroughDrives, rawVolumeRoot, spelledPath, type PathNamespace, type PathOpener, type PathQueries, type RememberedReads, type SharePlacement } from './canonical-path';
import { placedReads } from './mapped-drives';
import { credentialLinkReads, credentialPlacer, followCredentialFolders, type CredentialFolder, type Place } from './link-index';
import { identityOf } from './link-index/folder-identity';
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
import { compassIndexRoot } from './compass-index-removal';
import { initPiLoader, type PiCodingAgentModule } from './pi-session/pi-loader';
import { piBinDir } from './pi-session/pi-bin-dir';
import { DEFAULT_RUNTIME_DIR } from './voice/runtime-dir';
import { daemonTokenFiles, serverDirIn } from './server-folder';
import { npmConfigFiles } from './npm-config-files';
import { DESKTOP_APP_NAME, DESKTOP_DEV_APP_NAME, desktopLogsIn, electronUserData, type UserDataPlace } from '../shared/desktop-user-data';
import { VS_CODE_APP_NAMES, vsCodeAppDataFromEnv, vsCodeSecretStoresIn } from '../shared/vscode-user-data';
import { TOOL_EDIT, TOOL_GENERATE_IMAGE, TOOL_IMPORT_ASSET, TOOL_WRITE } from '../shared/tool-names';
import { pageFolderId } from '../shared/page-folder-id';
import { isAgentArtifactRelative } from './artifacts/artifact-paths';
import { ASSETS_DIR, isDesignerRelative } from './design/design-paths';
import { CASELESS } from './name-case';

export { CASELESS } from './name-case';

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
  /** Paths below a folder entry, relative to it with `/` and as the gate compares names, that another entry classifies instead (the desktop's logs folder). */
  readonly except?: readonly string[];
  /** The typed write tools whose target in this folder entry the artifact and design write rules judge instead of the entry. */
  readonly writeRuleTools?: readonly string[];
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
  /** `target` has another name on the device of a credential folder whose files are being read, so it counts as that credential. */
  readonly indexing?: true;
  /**
   * Damocles cannot tell whether `target` reaches `folder`, which blocks it: a credential folder's files are not listed (`remote`,
   * `oversized`, `HardLinkNames`), or where the entry lies could not be read on another computer's mount (`unplaced`).
   */
  readonly undecided?: { readonly folder: string; readonly cause: 'remote' | 'oversized' | 'unplaced' };
  /** `target` is, in every spelling below a `writeRuleTools` entry, a file only typed writers write (`writerFileOf`). */
  readonly writerFile?: WriterFile;
}

/** An artifact's page or asset, a design's designer file, or a file below a design's `assets/`. */
export type WriterFile = 'artifactFile' | 'designerFile' | 'designAsset';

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
  DAMOCLES_DESIGNS_DIR: 'state',
  DAMOCLES_ARTIFACTS_DIR: 'state',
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

// Every typed tool that writes into the artifacts or designs folder; ImportAsset names no target the gate reads, so its own run applies the rule.
const WRITE_RULE_TOOLS: readonly string[] = [TOOL_WRITE, TOOL_EDIT, TOOL_GENERATE_IMAGE, TOOL_IMPORT_ASSET];

/**
 * The control entries that do not depend on a chat's folder, read now, which the gate and the checkpoints read at each decision.
 * Throws when pi cannot be loaded or a daemon's record cannot be read.
 */
export async function controlRegistry(): Promise<ControlEntry[]> {
  // a relayed call can reach the gate on a computer where no chat has loaded pi yet
  const pi = await initPiLoader();
  if (pi === null) throw new Error('pi could not be loaded, so the folder its shell tools put first on PATH is not known');
  const [daemonTokens, npmConfig] = await Promise.all([daemonTokenFiles(homedir()), npmConfigFiles()]);
  return machineEntries(pi, daemonTokens, npmConfig);
}

/** Every control entry for a chat whose session folder is `cwd`, whatever the folder's trust: trusting it later makes its files count. */
export async function controlEntries(cwd: string): Promise<ControlEntry[]> {
  // a folder holding several authority files prompts with the first one's kind, in this order
  return [...(await controlRegistry()), ...folderEntries(cwd)].sort((a, b) => kindRank(a) - kindRank(b));
}

const KIND_ORDER: readonly ControlFileKind[] = ['permissionRules', 'hooks', 'mcp', 'piSettings', 'piExtensions'];

function kindRank(entry: ControlEntry): number {
  return entry.kind === undefined ? -1 : KIND_ORDER.indexOf(entry.kind);
}

/** The entries that do not depend on the chat's folder; `daemonTokens` from `daemonTokenFiles`, `npmConfig` from `npmConfigFiles`. */
function machineEntries(pi: PiCodingAgentModule, daemonTokens: readonly string[], npmConfig: readonly string[]): ControlEntry[] {
  const paths = platform().paths;
  const home = homedir();
  return [
    ...credentialEntries(paths, home, npmConfig),
    ...daemonTokens.map((file) => entry(file, 'credential', 'file')),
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
    // no text check sees every path a shell or another program builds, so only the typed writers reach these, under the write rules
    entry(DAMOCLES_ARTIFACTS_DIR, 'state', 'folder', { writeRuleTools: WRITE_RULE_TOOLS }),
    entry(DAMOCLES_DESIGNS_DIR, 'state', 'folder', { writeRuleTools: WRITE_RULE_TOOLS }),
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

/** Every credential entry but the daemons' tokens, with the desktop userData's logs, none of which needs pi; `npmConfig` from `npmConfigFiles`. */
function credentialEntries(paths: AppPaths, home: string, npmConfig: readonly string[]): ControlEntry[] {
  const vsCode = vsCodeStores(paths, home);
  return [
    entry(authFilePath(PI_AGENT_DIR), 'credential', 'siblings'),
    entry(piModelsPathIn(PI_AGENT_DIR), 'credential', 'siblings', { model: true }),
    entry(piModelsAppliedPathIn(PI_AGENT_DIR), 'credential', 'siblings', { model: true }),
    entry(piModelsAppliedRemotePathIn(PI_AGENT_DIR), 'credential', 'siblings', { model: true }),
    entry(piModelsSidecarPathIn(PI_AGENT_DIR), 'credential', 'siblings', { model: true }),
    ...privateFolderEntries(paths, home),
    ...vsCode.stores.map((store) => entry(store, 'credential', 'siblings')),
    ...vsCode.folders.map((folder) => entry(folder, 'credential', 'folder')),
    // npm's config picks the registry the MCP installs come from and holds its tokens
    ...npmConfig.map((file) => entry(file, 'credential', 'siblings')),
  ];
}

/** Every credential folder entry of Damocles' own, with the desktop userData's logs. */
function privateFolderEntries(paths: AppPaths, home: string): ControlEntry[] {
  return [
    entry(sshKeyFolderIn(DAMOCLES_HOME_DIR), 'credential', 'folder'),
    entry(MCP_OAUTH_DIR, 'credential', 'folder'),
    entry(mcpOAuthFilesDir(), 'credential', 'folder'),
    entry(localProfileDir(), 'credential', 'folder'),
    entry(remoteProfilesDir(), 'credential', 'folder'),
    ...desktopUserData(paths, home).flatMap(({ folder, logs }) => {
      const below = compareKey(path.relative(path.resolve(folder), path.resolve(logs)).split(path.sep).join('/'));
      return [entry(folder, 'credential', 'folder', { except: [below] }), entry(logs, 'state', 'folder')];
    }),
    // minidumps hold the memory of every process, decrypted secrets included
    ...(paths.privateData?.crashDumps === undefined ? [] : [entry(paths.privateData.crashDumps, 'credential', 'folder')]),
  ];
}

/** The folders the link index tables for `entries`' credentials: a folder entry's whole, a `siblings` entry's kept to the names starting with its own. */
const credentialTables = (entries: readonly ControlEntry[]): CredentialFolder[] => entries.flatMap((entry) => {
  if (entry.class !== 'credential' || entry.extent === 'file') return [];
  return [entry.extent === 'folder' ? { folder: entry.path } : { folder: path.dirname(entry.path), names: [path.basename(entry.path)] }];
});

/**
 * Starts the link index's tables of the credential entries' folders (`followCredentialFolders`) as a host starts, without loading
 * pi, so a decision rarely meets one still being read (docs/link-index.md "Credential folders").
 */
export async function followCredentialFoldersAtStart(): Promise<void> {
  return followCredentialFolders(credentialTables(credentialEntries(platform().paths, homedir(), await npmConfigFiles())));
}

/**
 * This host's own desktop userData, then each desktop build's default one on this computer it is not: Windows' DPAPI and the
 * safeStorage keychain let any process of this user decrypt a build's secrets, whichever build runs here.
 */
function desktopUserData(paths: AppPaths, home: string): ReadonlyArray<{ readonly folder: string; readonly logs: string }> {
  const place = userDataPlace(paths, home);
  const defaults = [DESKTOP_APP_NAME, DESKTOP_DEV_APP_NAME].map((name) => {
    const folder = electronUserData(name, place);
    return { folder, logs: desktopLogsIn(folder) };
  });
  return uniqueFolders([...(paths.privateData === undefined ? [] : [paths.privateData]), ...defaults], (data) => data.folder);
}

/**
 * This host's own VS Code secret stores (in VS Code, its window's user data, wherever `--user-data-dir` puts it), then those of each
 * VS Code build's default user data on this computer: DPAPI and the keychain let any process of this user decrypt them.
 */
function vsCodeStores(paths: AppPaths, home: string): { readonly stores: readonly string[]; readonly folders: readonly string[] } {
  const place = userDataPlace(paths, home);
  const fromEnv = vsCodeAppDataFromEnv(place.env, place.platform);
  const defaults = VS_CODE_APP_NAMES.flatMap((name) => [electronUserData(name, place), ...fromEnv.map((folder) => path.join(folder, name))].map((folder) => vsCodeSecretStoresIn(folder)));
  return {
    stores: uniqueFolders([...paths.credentialStores ?? [], ...defaults.flatMap(({ stores }) => stores)], (store) => store),
    folders: uniqueFolders([...paths.credentialFolders ?? [], ...defaults.flatMap(({ folders }) => folders)], (folder) => folder),
  };
}

/** Where Electron's default user data folders lie for this process: in main's app data folder where a desktop core runs, else by the platform rule. */
const userDataPlace = ({ appData }: AppPaths, home: string): UserDataPlace => ({ platform: process.platform, env: process.env, home, ...(appData !== undefined ? { appData } : {}) });

/** `all` without a later one whose folder is an earlier one's, as the file system compares names. */
function uniqueFolders<T>(all: readonly T[], folderOf: (item: T) => string): T[] {
  const key = (item: T): string => compareKey(path.resolve(folderOf(item)));
  return all.filter((item, at) => all.findIndex((other) => key(other) === key(item)) === at);
}

/**
 * The entries the readers find through a chat's folder; those below it are also matched by name in every other folder
 * (`controlNames`). `hostFiles`: the host's own settings files for that folder.
 */
function folderEntries(cwd: string, hostFiles: readonly string[] = platform().paths.hostPermissionSettings?.(cwd) ?? []): ControlEntry[] {
  const projectPi = piProjectConfigDir(cwd);
  const personal = personalConfigRoot(cwd);
  return [
    ...permissionRuleSources({ path: cwd, personalFiles: true }).map((source) => entry(source.file, 'authority', 'siblings', { kind: 'permissionRules' })),
    ...hostFiles.map((file) => entry(file, 'authority', 'folder', { kind: 'permissionRules' })),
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
  const found = namesOf(folderEntries(NAME_PROBE), keySegments);
  namesByHost.set(hostPaths, found);
  return found;
}

/** Each of `entries` below NAME_PROBE once, relative to it, its segments keyed by `segmentsOf`. */
function namesOf(entries: readonly ControlEntry[], segmentsOf: (relative: string) => string[]): ControlName[] {
  const names = new Map<string, ControlName>();
  for (const found of entries) {
    const relative = path.relative(NAME_PROBE, found.path);
    if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) continue;
    const segments = segmentsOf(relative);
    names.set(`${found.kind}:${found.extent}:${segments.join('/')}`, { entry: { ...found, path: relative }, segments });
  }
  return [...names.values()];
}

/**
 * Whether a path below folder entry `entry`, relative to it, is or lies below one of its `except` paths, compared as the gate
 * compares names. `text`: the path is a command's text, read as Win32 opens it (`keySegments`). A path that climbs with `..` is
 * never left out, since it may leave the excepted folder.
 */
export function excepted(entry: ControlEntry, relative: string, { text = false }: { text?: boolean } = {}): boolean {
  if (entry.except === undefined) return false;
  const segments = text ? keySegments(relative) : relative.split(/[\\/]/).filter((segment) => segment !== '' && segment !== '.').map(compareKey);
  const joined = segments.join('/');
  return !segments.includes('..') && entry.except.some((below) => joined === below || joined.startsWith(`${below}/`));
}

// The folder file the VS Code host adds to a chat's permission rules (`vsCodePermissionSettings`), which a bundle carries on no host.
const VS_CODE_FOLDER_SETTINGS: readonly string[] = ['.vscode', 'settings.json'];

let bundleNames: readonly ControlName[] | undefined;

/**
 * One segment as a bundle's names compare on every host: as Windows opens it (no stream suffix, no trailing dots and spaces) and
 * without case, the strictest of the hosts' readings.
 */
export function bundleSegmentKey(segment: string): string {
  const plain = streamless(segment);
  const stripped = segment === '.' || segment === '..' ? plain : plain.replace(/[. ]+$/, '');
  return (stripped === '' ? plain : stripped).toLowerCase();
}

/**
 * The project-level control file a bundle's relative path is or lies below, by name in any folder (`assets/.mcp.json`), the same
 * on every host: every reader's names and the VS Code host's own, compared by `bundleSegmentKey`.
 */
export function controlNameIn(relative: string): ControlName | undefined {
  const segmentsOf = (text: string): string[] => text.split(/[\\/]/).filter((segment) => segment !== '' && segment !== '.').map(bundleSegmentKey);
  bundleNames ??= namesOf(folderEntries(NAME_PROBE, [path.join(NAME_PROBE, ...VS_CODE_FOLDER_SETTINGS)]), segmentsOf);
  const segments = segmentsOf(relative);
  return bundleNames.find((name) => nameEnd(name, segments) >= 0);
}

/** The file of a path on win32: an NTFS stream suffix (`auth.json::$DATA`) names a stream of that same file. Its Win32-rewritten form is another path (`ControlIndex.forms`). */
function openedForm(written: string, queries: PathQueries): string {
  if (process.platform !== 'win32') return written;
  const target = onLocalDrive(written, queries);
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

/**
 * Where the classifier reads `target`: as the write rules place it (`placementThroughDrives`, a mapped drive followed to its
 * share), a share of a host that may be this computer placed as this computer's, so the stricter reading wins; undefined for a
 * path it does not place.
 */
function gatePlacement(target: string, queries: PathQueries): SharePlacement | undefined {
  const placed = placementThroughDrives(target, queries);
  return placed !== undefined && 'ifThisComputer' in placed ? placed.ifThisComputer : placed;
}

/** `canonicalPath` with each link the walk follows placed as `gatePlacement` places it. */
function gateCanonical(p: string, queries: PathQueries): string {
  return canonicalPath(p, queries, gatePlacement);
}

/** `target`, or the drive path it opens as `gatePlacement` places it. */
function onLocalDrive(target: string, queries: PathQueries): string {
  const placed = gatePlacement(target, queries);
  return placed !== undefined && 'drivePath' in placed ? placed.drivePath : target;
}

/**
 * The path below a share of this computer Windows cannot place, read as `gatePlacement` reads `target`, else undefined; an admin
 * share only its name placed (`SharePlacement.unread`) is read at its drive's root and as such a share too.
 */
function unreadableShareBelow(target: string, queries: PathQueries): string | undefined {
  const placed = gatePlacement(target, queries);
  if (placed === undefined) return undefined;
  return 'unplaced' in placed ? (placed.unplaced === 'unreadableShare' ? placed.below : undefined) : placed.unread;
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
  /** Device and inode of an existing file entry, which a hard link elsewhere shares. */
  readonly identity?: string;
  /** Where it lies on another computer (`remoteEntries`), which nothing read while indexing it. */
  readonly remote?: RemoteEntry;
  /** Where it lies could not be read on another computer's mount on its way (`remoteEntries`), so any folder or other name may be it. */
  readonly unplaced?: true;
}

/** An entry's place on another computer: the device of the mount holding it, and its path resolved as far as this computer's links lead. */
interface RemoteEntry {
  readonly device: bigint | undefined;
  readonly at: string;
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
  /** The entries a path is classified against by its own spellings. */
  private readonly known: readonly IndexedEntry[];
  /** Every entry, which another name of a file is classified against (`hardLinked`), whatever `leftTo` left out. */
  private readonly all: readonly IndexedEntry[];
  /** The compare key of every folder an entry key lies strictly below. */
  private readonly holders: ReadonlySet<string>;
  private readonly names: readonly ControlName[] = controlNames();
  private readonly queries: PathQueries;
  // only a run's index keeps what it worked out, since a settle runs the same reads as guesses first and as answers later
  private readonly memo: RunMemo | undefined;

  private constructor(known: readonly IndexedEntry[], queries: PathQueries, all: readonly IndexedEntry[] = known, holders?: ReadonlySet<string>, memo?: RunMemo) {
    this.known = known;
    this.all = all;
    this.queries = queries;
    this.holders = holders ?? holdersOf(known);
    this.memo = memo;
  }

  /** This index reading a call's paths, and Windows' placement of its shares, with `targets`, its entries kept; take one per run of the verdict, never across runs. */
  reading(targets: PathQueries): ControlIndex {
    return new ControlIndex(this.known, targets, this.all, this.holders, { walked: new Map(), forms: { node: new Map(), win32: new Map() }, canonical: new Map(), spellings: new Map(), classified: new Map(), below: new Map() });
  }

  /**
   * This index for a call of `tool`, whose target's own path the write rules judge instead of the entries naming it in
   * `ControlEntry.writeRuleTools`; a file sharing its content with one of their files through another name still counts.
   */
  leftTo(tool: string): ControlIndex {
    const known = this.known.filter((indexed) => indexed.entry.writeRuleTools?.includes(tool) !== true);
    if (known.length === this.known.length) return this;
    const left = new ControlIndex(known, this.queries, this.all);
    return this.memo === undefined ? left : left.reading(this.queries);
  }

  /**
   * The index of a chat whose session folder is `cwd`, its entries read through `reads.entries`' settle, so none on the host thread
   * by default, but those whose path passes another computer's mount, placed from the mount table and the link texts there alone (`remoteEntries`), and the link
   * index's tables of its credential folders kept (`followCredentialFolders`) with the same placement.
   */
  static async load(cwd: string, reads: ControlIndexReads = {}): Promise<ControlIndex> {
    const entries = reads.entries ?? placedReads(credentialLinkReads());
    const listed = await controlEntries(cwd);
    const place = credentialPlacer();
    const indexed = async (): Promise<IndexedEntry[]> => {
      const remote = await remoteEntries(listed, place);
      // `settle` makes one read per run, about twenty runs for each entry's walk from its root
      return entries.settleInWaves(listed.map((entry) => {
        const there = remote.get(entry);
        return there === undefined ? (queries: PathQueries) => indexedEntry(entry, queries) : () => indexedAs(entry, [...new Set([path.resolve(entry.path), ...(there.at === undefined ? [] : [there.at])])], there.known);
      }));
    };
    const [known] = await Promise.all([indexed(), followCredentialFolders(credentialTables(listed), place)]);
    return new ControlIndex(known, reads.targets ?? entries.queries);
  }

  /** `p` resolved through its links with this index's reads, which never touch a path off this computer's drives that the caller kept them from. */
  canonical(p: string): string {
    const known = this.memo?.canonical.get(p);
    if (known !== undefined) return known;
    const found = gateCanonical(p, this.queries);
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

  /** `p` as spelled (8.3 names, stored case, no `\\?\`, a share or device path of this computer on its drive) and as it resolves through links. */
  private spellings(p: string): string[] {
    const known = this.memo?.spellings.get(p);
    if (known !== undefined) return known;
    const found = spellingsOf(this.placed(p), this.queries, this.memo?.walked, (opened) => this.canonical(opened));
    this.memo?.spellings.set(p, found);
    return found;
  }

  /** `p`, or on a share or device path of this computer that Windows places, the same file on its drive (`gatePlacement`). */
  private placed(p: string): string {
    return onLocalDrive(p, this.queries);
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
    const found = this.pathMatch(resolved);
    // a credential needs no further read
    if (found?.class === 'credential') return found;
    return stricterMatch(found, this.hardLinked(this.placed(resolved)));
  }

  /** The entry of `entries` `resolved` is or lies below by its path, as spelled and as it resolves, whatever other names it has. */
  private pathMatch(resolved: string, entries: readonly IndexedEntry[] = this.known): ControlMatch | undefined {
    const spellings = this.spellings(resolved);
    const keys = [...new Set(spellings.map(compareKey))];
    let found: ControlMatch | undefined;
    // a share Windows cannot place may hold any folder, so a credential's trailing segments below it name that credential, as
    // written or where a link leads (`canonicalPath` ends at such a link's target)
    for (const spelling of new Set([resolved, ...spellings])) {
      const below = unreadableShareBelow(spelling, this.queries);
      if (below !== undefined) found = stricterMatch(found, this.credentialTail(below, resolved));
    }
    // a raw volume holds every file on it
    const volume = rawVolumeRoot(resolved, this.queries);
    const volumeKey = volume === undefined ? undefined : compareKey(volume);
    for (const indexed of entries) {
      if (volumeKey !== undefined && indexed.keys.some((key) => atOrBelow(key, volumeKey))) found = stricterMatch(found, matchOf(indexed.entry, resolved));
      if (!keys.some((key) => this.covers(indexed, key))) continue;
      const writerFile = writerFileOf(indexed, keys);
      found = stricterMatch(found, { ...matchOf(indexed.entry, resolved), ...(writerFile !== undefined ? { writerFile } : {}) });
    }
    for (const spelling of spellings) found = stricterMatch(found, this.byName(spelling, resolved));
    return found;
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
    if (indexed.entry.extent === 'folder') return indexed.keys.some((entryKey) => atOrBelow(key, entryKey) && !excepted(indexed.entry, key.slice(entryKey.length)));
    if (indexed.entry.extent === 'file') return indexed.keys.includes(key);
    // the file itself, a name beside it that starts with its name, or anything below either; a name holds no separator, so the
    // first segment below the folder starts with it exactly when the rest does
    return indexed.besides.some(({ folder, name, below }) => strictlyBelow(key, folder) && key.startsWith(name, below));
  }

  /**
   * The entry an existing file with more than one hard link shares its content with, which no path comparison sees: a file entry by
   * its device and inode, and each other name of the file (`PathQueries.hardLinkNames`) by its path. A file on the device of a
   * credential folder whose files are being read counts as that folder's, marked `indexing`. Every entry counts, those `leftTo`
   * left out included, since no write rule judges a file by another of its names.
   */
  private hardLinked(target: string): ControlMatch | undefined {
    const canonical = this.canonical(target);
    // the exact identity is read only for a file with another name, which few paths are
    const plain = this.queries.lstat(canonical);
    if (plain === null || !plain.isFile() || plain.nlink <= 1) return undefined;
    const stats = this.queries.lstatBigint(canonical);
    if (stats === null || !stats.isFile() || stats.nlink <= 1n) return undefined;
    const identity = identityOf(stats);
    let found: ControlMatch | undefined;
    for (const indexed of this.all) {
      if ((indexed.identity ?? this.remoteIdentity(indexed, stats.dev)) === identity) found = stricterMatch(found, matchOf(indexed.entry, target));
    }
    if (found?.class === 'credential') return found;
    // any other name of the file may be an entry whose place could not be read; an entry a name matches outright wins over it
    const unplaced = this.unplacedMatch(target);
    const linked = this.queries.hardLinkNames(canonical);
    if ('indexing' in linked) {
      const folder = this.pathMatch(linked.indexing, this.all);
      return stricterMatch(stricterMatch(found, folder === undefined ? undefined : { ...retargeted(folder, target), indexing: true }), unplaced);
    }
    // only a credential folder has a table, so one that cannot list its files leaves a credential undecided
    if ('undecided' in linked) return stricterMatch(unplaced, { class: 'credential', entry: linked.undecided, target, undecided: { folder: linked.undecided, cause: linked.cause } });
    const own = compareKey(canonical);
    for (const name of linked.names) {
      const match = this.nameMatch(name, own, target);
      if (match !== undefined) found = stricterMatch(found, retargeted(match, target));
    }
    return stricterMatch(found, unplaced);
  }

  /** The strictest entry whose place could not be read (`IndexedEntry.unplaced`), of class `cls` if given, as an undecided match for `target`, which may reach it. */
  private unplacedMatch(target: string, cls?: ControlClass): ControlMatch | undefined {
    let found: ControlMatch | undefined;
    for (const indexed of this.all) {
      if (indexed.unplaced !== true || (cls !== undefined && indexed.entry.class !== cls)) continue;
      found = stricterMatch(found, { ...matchOf(indexed.entry, target), undecided: { folder: indexed.entry.path, cause: 'unplaced' } });
    }
    return found;
  }

  /** For a search or an upload of folder `folder`, a credential whose place could not be read, which the folder may hold, as an undecided match. */
  unplacedIn(folder: string): ControlMatch | undefined {
    return this.isFolder(folder) ? this.unplacedMatch(folder, 'credential') : undefined;
  }

  /**
   * The entry another name of `target` is or lies below, by its text alone: a hard-link reader lists physical paths in stored case,
   * under every mount point of their volume, so no link or 8.3 name needs reading; `own` is the key of `target`'s canonical path.
   */
  private nameMatch(name: string, own: string, target: string): ControlMatch | undefined {
    const placed = this.placed(name);
    const key = compareKey(placed);
    if (key === own) return undefined;
    const below = unreadableShareBelow(name, this.queries);
    let found = below === undefined ? undefined : this.credentialTail(below, target);
    for (const indexed of this.all) if (this.covers(indexed, key)) found = stricterMatch(found, matchOf(indexed.entry, target));
    return stricterMatch(found, this.byName(placed, target));
  }

  /**
   * The identity of file entry `indexed` on another computer, read only for a file on the device of the mount holding it, which the
   * call reads from that computer already.
   */
  private remoteIdentity(indexed: IndexedEntry, dev: bigint): string | undefined {
    const remote = indexed.remote;
    if (remote === undefined || indexed.entry.extent === 'folder' || (remote.device !== undefined && remote.device !== dev)) return undefined;
    return fileIdentity(gateCanonical(remote.at, this.queries), this.queries).identity;
  }

  /** The entry regular file `p` (absolute) shares its content with through another name (`hardLinked`), read with this index's reads; undefined for any other path. */
  linkedEntry(p: string): ControlMatch | undefined {
    return this.hardLinked(this.placed(path.resolve(p)));
  }

  /** For a folder on a share of this computer Windows cannot place, whether a path below it, relative to it, is a credential by its trailing segments (`classify`). */
  unplacedCredentials(folder: string): ((relative: string) => boolean) | undefined {
    const below = unreadableShareBelow(folder, this.queries);
    return below === undefined ? undefined : (relative) => this.credentialTail(path.join(below, relative), folder) !== undefined;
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
function spellingsOf(p: string, queries: PathQueries, walked?: Map<string, string>, canonical = (opened: string) => gateCanonical(opened, queries)): string[] {
  const opened = openedForm(path.resolve(p), queries);
  return [...new Set([spelledPath(opened, queries, walked), canonical(opened)])];
}

function indexedEntry(entry: ControlEntry, queries: PathQueries): IndexedEntry {
  return indexedAs(entry, spellingsOf(entry.path, queries), entry.extent !== 'folder' ? fileIdentity(gateCanonical(entry.path, queries), queries) : {});
}

/** `entry` indexed under `spellings`, with what else is known of it. */
function indexedAs(entry: ControlEntry, spellings: readonly string[], known: Pick<IndexedEntry, 'identity' | 'remote'>): IndexedEntry {
  const keys = spellings.map(compareKey);
  return {
    entry,
    spellings,
    keys,
    besides: entry.extent !== 'siblings' ? [] : keys.map((key) => {
      const folder = path.dirname(key);
      return { folder, name: path.basename(key), below: folder.endsWith(path.sep) ? folder.length : folder.length + 1 };
    }),
    ...known,
  };
}

/** An entry whose path passes another computer's mount, indexed from its placement alone: where it lies, and what else is known of it. */
interface PlacedEntry {
  readonly at: string | undefined;
  readonly known: Pick<IndexedEntry, 'identity' | 'remote' | 'unplaced'>;
}

/**
 * The entries whose path passes another computer's mount by the mount table (`place`, Linux), each placed without reading its path
 * as written: on that computer, with the device of the mount holding it and its path as far as the links on the way lead; on this
 * computer through links there, at its real path, a file entry with its identity; or unplaced. None elsewhere, where no mount table
 * is read.
 */
async function remoteEntries(entries: readonly ControlEntry[], place: Place | undefined): Promise<Map<ControlEntry, PlacedEntry>> {
  if (process.platform !== 'linux' || place === undefined) return new Map();
  const placed = await Promise.all(entries.map(async (entry) => [entry, await place(entry.path)] as const));
  return new Map(placed.flatMap(([entry, at]): Array<readonly [ControlEntry, PlacedEntry]> => {
    if ('remote' in at) return [[entry, { at: at.at, known: { remote: { device: at.device, at: at.at } } }]];
    if ('unplaced' in at) return [[entry, { at: undefined, known: { unplaced: true } }]];
    if ('real' in at && at.through === true) return [[entry, { at: at.real, known: entry.extent !== 'folder' && at.stats.isFile() ? { identity: identityOf(at.stats) } : {} }]];
    return 'missing' in at && at.at !== undefined ? [[entry, { at: at.at, known: {} }]] : [];
  }));
}

function fileIdentity(canonical: string, queries: PathQueries): { identity?: string } {
  const stats = queries.lstatBigint(canonical);
  return stats?.isFile() ? { identity: identityOf(stats) } : {};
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

/** `match` found through another name of its file, `target`, which no typed writer writes as that file. */
function retargeted(match: ControlMatch, target: string): ControlMatch {
  return { class: match.class, entry: match.entry, target, ...(match.kind ? { kind: match.kind } : {}), ...(match.model ? { model: true as const } : {}) };
}

/**
 * The typed writer's file `keys` name below `writeRuleTools` entry `indexed`, compared in every spelling and the canonical form;
 * undefined when one of them names any other file.
 */
function writerFileOf(indexed: IndexedEntry, keys: readonly string[]): WriterFile | undefined {
  if (indexed.entry.writeRuleTools === undefined) return undefined;
  const files = keys.flatMap((key) => indexed.keys.filter((entryKey) => strictlyBelow(key, entryKey)).map((entryKey) => writerFileBelow(indexed.entry.path, key.slice(entryKey.length).split(path.sep).filter((segment) => segment !== ''))));
  return files.length > 0 && files.every((file) => file === files[0]) ? files[0] : undefined;
}

/** The typed writer's file `<chat id>/<name>/<rest>` below the artifacts or designs folder `root` is, by the write rules' own names. */
function writerFileBelow(root: string, below: readonly string[]): WriterFile | undefined {
  const [chatId, name, ...rest] = below;
  if (chatId === undefined || name === undefined || rest.length === 0 || pageFolderId(chatId, name) === undefined) return undefined;
  const relative = rest.join('/');
  if (root === path.resolve(DAMOCLES_ARTIFACTS_DIR)) return isAgentArtifactRelative(relative) ? 'artifactFile' : undefined;
  if (isDesignerRelative(relative)) return 'designerFile';
  // keys hold the case the file system compares
  return rest.length > 1 && rest[0] === compareKey(ASSETS_DIR) ? 'designAsset' : undefined;
}

/** What a search rooted at `root` leaves out: walk overrides naming each credential entry below it, and tests of a file the search found. */
export interface CredentialExclusions {
  /** `!/<path>` overrides, relative to the root with `/`; they go after the search's own globs, since the last matching override wins. */
  readonly overrides: readonly string[];
  /** Whether a path the walk listed below the root, relative to it, is or lies below a credential entry in any form it opens as (`openedForms`); string work alone. */
  covers(relative: string): boolean;
  /**
   * Whether a file the search found, in any form it opens as, shares a credential's content through another name
   * (`ControlIndex.linkedEntry`): `credential`, `undecided` where Damocles cannot tell yet (a credential folder's files on its
   * device are being read, lie on another computer, or its names cannot be read), or false, also for a file gone.
   */
  hardLinked(file: string): Promise<LinkedCredential>;
}

export type LinkedCredential = 'credential' | 'undecided' | false;

/**
 * The credential entries below `root` as a search of a chat in `cwd` leaves them out, from one index read off the host thread. The walk
 * lists no link, so a listed path lies below the root as spelled.
 */
export async function credentialExclusions(root: string, cwd: string): Promise<CredentialExclusions> {
  const reads = placedReads(credentialLinkReads());
  const index = await ControlIndex.load(cwd, { entries: reads });
  const { found, unplaced, unknown } = await reads.settle(() => ({ found: index.below(root, 'credential'), unplaced: index.unplacedCredentials(root), unknown: index.unplacedIn(root) }));
  // the gate blocks such a search first; this index may be newer than the gate's
  if (unknown !== undefined) throw new Error(`Damocles could not read where ${unknown.entry} lies, so a search of ${root} cannot leave it out`);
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
  const hardLinked = async (file: string): Promise<LinkedCredential> => {
    const linked = await Promise.all(openedForms(file).map(async (form): Promise<LinkedCredential> => {
      try {
        // through a link, as rg reads a file named on its command line; the walk lists none
        const stats = await stat(form, { bigint: true });
        if (stats.nlink <= 1n) return false;
        const match = await reads.settle((queries) => index.reading(queries).linkedEntry(form));
        if (match?.class !== 'credential') return false;
        return match.indexing === true || match.undecided !== undefined ? 'undecided' : 'credential';
      } catch (err) {
        // a file gone since the walk listed it is no content rg can read
        return (err as NodeJS.ErrnoException).code === 'ENOENT' ? false : 'undecided';
      }
    }));
    return linked.includes('credential') ? 'credential' : linked.includes('undecided') ? 'undecided' : false;
  };
  return { overrides, covers, hardLinked };
}

/** A path as a glob that matches it alone: each glob character as a one-character class. A `!` past a line's start is literal, and `[!]` would open a negated class. */
function escapeGlob(text: string): string {
  return text.replace(/[[\]*?{}\\]/g, (char) => `[${char}]`);
}

/** Which tools write a typed writer's file, for a blocked call of any other. */
function writerFileReason(file: WriterFile): LocalizedText {
  switch (file) {
    case 'artifactFile': return l("Only Write and Edit write an artifact's page, and only Write, Edit, GenerateImage and ImportAsset its assets; the shell and other tools only read them.");
    case 'designerFile': return l("Only Write, Edit and GenerateImage write a design's designer files, and only RemoveDesignFile deletes its screens, variants and shared files; the shell and other tools only read them.");
    case 'designAsset': return l("Only ImportAsset and ExtractTokens write a design's assets; the shell and other tools only read them.");
  }
}

/** Why Damocles cannot tell whether a call reaches `folder` (`ControlMatch.undecided`), naming it. */
function undecidedReason({ folder, cause }: NonNullable<ControlMatch['undecided']>): LocalizedText {
  switch (cause) {
    case 'remote': return l('This file has another name, and Damocles cannot tell whether it is a file in {0}, which holds your sign-ins: that folder lies on another computer, where Damocles does not list its files.', folder);
    case 'oversized': return l('This file has another name, and Damocles cannot tell whether it is a file in {0}, which holds your sign-ins: that folder holds more files than Damocles lists.', folder);
    case 'unplaced': return l('Damocles could not find where {0} lies, since a link on its way, on another computer, could not be read. Until it can, Damocles cannot tell whether this call reaches it.', folder);
  }
}

const CREDENTIAL_REASON = 'This file holds your sign-ins and keys, so Damocles never lets the agent read or change it.';
const MODEL_REASON = "The agent can't change your models. Change them in Settings.";
const STATE_REASON = "This is Damocles' own data, which only Damocles changes.";

/**
 * The blocked tool card's data: a read of a model file shows the credential line, a write of one the model line. `command` and
 * `call`: a shell command or another tool that may read or write the file, which blocks state it may only read.
 */
export function controlFileBlock(match: ControlMatch, access: 'read' | 'write' | 'command' | 'call'): ControlFileBlock {
  if (match.undecided !== undefined) return { kind: match.class === 'state' ? 'state' : 'credential', reason: undecidedReason(match.undecided) };
  if (match.class === 'state' && match.writerFile !== undefined) return { kind: 'state', reason: writerFileReason(match.writerFile) };
  if (match.class === 'state') {
    if (access === 'command') return { kind: 'state', reason: l("Damocles could not tell that this command only reads Damocles' own data, which only Damocles changes.") };
    if (access === 'call') return { kind: 'state', reason: l("Damocles could not tell that this call only reads Damocles' own data, which only Damocles changes.") };
    return { kind: 'state', reason: l(STATE_REASON) };
  }
  if (match.model && access !== 'read') return { kind: 'model', reason: l(MODEL_REASON) };
  if (match.indexing) return { kind: 'credential', reason: l('Damocles is still reading the files of a folder that holds your sign-ins, and this file has another name on its drive, so it counts as one of them until Damocles has read them all. Try again in a moment.') };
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
