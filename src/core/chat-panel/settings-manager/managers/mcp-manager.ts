import type { FileWatcher } from "../../../../platform/file-watcher";
import type { Disposable } from "../../../../platform/disposable";
import type { Memento } from "../../../../platform/key-value-state";
import type { Platform } from "../../../../platform/platform";
import type { SettingsScope } from "../../../../platform/settings-store";
import * as path from "path";
import { homedir } from "os";
import { LOCAL_MCP_RELATIVE_PATH, MCP_REMOTE_AVAILABLE_SETTING, MCP_TOOL_EXPOSURE_SETTING, mcpServerNamespaceKey, RELAYABLE_SOURCES, type McpServerPlacement } from "../../../../shared/types/mcp";
import type { RelayedMcpServer } from "../../../../shared/remote-user";
import type { RemoteHost } from "../../../../platform/remote-host";
import { currentPin } from "../../../client-snapshots";
import { relayedServerConfig, relaysPersonalMcp, remoteAvailableNames } from "../../../pi-session/mcp/relayed-mcp";
import { personalConfigRoot, personalFilesTrusted, worktreeProjectOf } from "../../../worktrees/personal-config";
import type {
  McpConfigError,
  McpServerConfig,
  McpServerSource,
  McpServerStatusInfo,
  McpToolExposureScope,
  McpToolExposureSetting,
  McpToolInfo,
} from "../../../../shared/types/mcp";
import type { McpServerEntry } from "../types";
import type { McpScope } from "../../../session-types";
import type { McpServerSpec } from "../../../pi-session/mcp/types";
import { windowSettingsProject, type FolderTarget } from "../../../workspace-folders/folder-registry";
import { folderKey } from "../../../workspace-folders/folder-key";
import {
  mergeMcpEntries,
  orderMcpSources,
  readMcpConfigFile,
  readGlobalMcpSources,
  sourceBatch,
  localMcpConfigPath,
  piProjectMcpConfigPath,
  workspaceMcpConfigPath,
  CODEX_CONFIG_PATH,
  DAMOCLES_MCP_CONFIG_PATH,
  PI_MCP_CONFIG_PATH,
  MCP_SCOPE_BY_SOURCE,
  REPO_AUTHORED_BY_SOURCE,
  VALUE_FORMAT_BY_SOURCE,
} from "./mcp-config-import";
import type { McpSourceServers } from "./mcp-config-import";
import { McpWriteError, migrateOwnedMcpFile } from "./mcp-config-write";
import { isLocalMcpFileUnignored } from "./mcp-local-gitignore";
import { isFormEditableMcpServerConfig } from "./mcp-config-validate";
import { createMcpToolName, legacyServerPrefixMap, parseLegacyMcpToolName } from "../../../pi-session/mcp/naming";
import { resolveConfigPath } from "../../../pi-session/mcp/utils";
import { stripControlChars } from "../../../pi-session/untrusted-text";
import { ASSET_SOURCE_PRECEDENCE_SETTING, getAssetSourcePrecedence } from "../../../asset-sources";
import { serializeSettingWrite } from "../../../settings-write-chain";
import { log } from "../../../logger";
import { verbatim } from "../../../l10n";
import { userConfigBase } from "../../../config/local-config-path";

/** workspaceState key for the disabled user-scope server names, window-wide. */
export const MCP_DISABLED_SERVERS_KEY = "damocles.mcp.disabledServers";
/** workspaceState key for the disabled folder-scope server names, `Record<folderKey, string[]>`. */
export const MCP_DISABLED_PROJECT_SERVERS_KEY = "damocles.mcp.disabledProjectServers";
/** workspaceState flag set once the pre-split disabled names have been copied into the project lists. */
export const MCP_DISABLED_SPLIT_MIGRATED_KEY = "damocles.mcp.disabledProjectServersMigrated";
/**
 * workspaceState progress of an unfinished split: the pre-split names, the folders already copied into,
 * and per folder the names the user has toggled there since, which the split no longer touches.
 */
export const MCP_DISABLED_SPLIT_PENDING_KEY = "damocles.mcp.disabledProjectServersMigrationPending";
/** workspaceState key for user-scope names enabled despite a config `enabled: false`, window-wide. */
export const MCP_ENABLED_SERVERS_KEY = "damocles.mcp.enabledServers";
/** workspaceState key for folder-scope names enabled despite a config `enabled: false`, `Record<folderKey, string[]>`. */
export const MCP_ENABLED_PROJECT_SERVERS_KEY = "damocles.mcp.enabledProjectServers";

export type McpToolExposureMap = Record<string, Record<string, McpToolExposureSetting>>;

/** Server description cap shared with the ToolSearch menu line. */
const MAX_SERVER_DESCRIPTION_CHARS = 120;

/** A server's one-line description: control characters flattened, capped at 120 characters. */
export function serverDescriptionLine(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  const flattened = stripControlChars(text);
  if (!flattened) return undefined;
  return flattened.length > MAX_SERVER_DESCRIPTION_CHARS ? `${flattened.slice(0, MAX_SERVER_DESCRIPTION_CHARS - 3)}...` : flattened;
}

/** `~`, `~/…` (and `~\…` on Windows) name the home directory, as pi's `expandHome` reads them. */
function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
    return path.join(homedir(), value.slice(2));
  }
  return value;
}

/**
 * pi's path rules for a stdio entry (`pi-coding-agent/src/extensions/mcp/runtime.ts`
 * `createDefaultTransport`): `cwd` resolves against `baseDir`, which is also the default, so no server
 * inherits the host process's working directory. In a pi-format entry `~` expands in `command`, `args`
 * and `cwd`; a legacy entry keeps its `${VAR}`/`$env:VAR` expansion of `cwd` and leaves `command` and
 * `args` as written. Returns a copy; the stored entry stays as written.
 */
function resolveStdioPaths(config: McpServerConfig, baseDir: string, valueFormat: "pi" | "legacy"): McpServerConfig {
  if (!("command" in config)) return config;
  if (valueFormat === "legacy") return { ...config, cwd: path.resolve(baseDir, resolveConfigPath(config.cwd ?? ".")!) };
  const expanded = { ...config, command: expandHome(config.command), cwd: path.resolve(baseDir, expandHome(config.cwd ?? ".")) };
  if (config.args) expanded.args = config.args.map(expandHome);
  return expanded;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The scopes a migration may write: never the repository's committed `.damocles/settings.json`. */
const MIGRATABLE_SCOPES: readonly SettingsScope[] = ["user", "local"];

interface DisabledSplitPending {
  names: string[];
  migratedFolders: string[];
  decided: Record<string, string[]>;
}

function readSplitPending(raw: unknown): DisabledSplitPending | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const { names, migratedFolders, decided } = raw as Record<string, unknown>;
  if (!Array.isArray(names) || !Array.isArray(migratedFolders)) return undefined;
  const strings = (values: unknown[]): string[] => values.filter((value): value is string => typeof value === "string");
  const decidedByFolder: Record<string, string[]> = {};
  if (decided && typeof decided === "object" && !Array.isArray(decided)) {
    for (const [key, list] of Object.entries(decided)) {
      if (Array.isArray(list)) decidedByFolder[key] = strings(list);
    }
  }
  return { names: strings(names), migratedFolders: strings(migratedFolders), decided: decidedByFolder };
}

/** The pre-split names still in force for a folder the split has not reached. */
function legacyNamesFor(pending: DisabledSplitPending, folderKey: string): string[] {
  const decided = new Set(pending.decided[folderKey] ?? []);
  return pending.names.filter(name => !decided.has(name));
}

/** Which of a folder's repository-authored files are trusted: its own while it is, its personal file while personalFilesTrusted admits it too. */
interface FolderTrust {
  readonly project: boolean;
  readonly local: boolean;
}

const UNTRUSTED: FolderTrust = { project: false, local: false };

/** Whether a source's servers are trusted in a folder; a source outside the working tree always is. */
function sourceTrusted(source: McpServerSource, trust: FolderTrust): boolean {
  if (!REPO_AUTHORED_BY_SOURCE[source]) return true;
  return source === "damocles-local" ? trust.local : trust.project;
}

/**
 * The sources folded after `target`, so they overwrite it on a name collision. Taken from the fold
 * that actually ran rather than from the static precedence.
 */
function sourcesFoldedAbove(target: McpServerSource, folded: readonly McpSourceServers[]): ReadonlySet<McpServerSource> {
  const above = new Set<McpServerSource>();
  let reached = false;
  for (const { source } of folded) {
    if (reached) above.add(source);
    else reached = source === target;
  }
  return above;
}

/**
 * The sources a repository could have authored whose file is not trusted (every one in an untrusted
 * workspace) are folded LOWEST instead of at their rank, keeping their order relative to each other. Folded at rank they would overwrite
 * same-named user-global servers, and the trust gate would then withhold the merged entry for being
 * repo-authored, so opening an untrusted repo that happens to name a server `github` would silently
 * stop your own trusted `github` from connecting.
 */
function demoteRepoAuthored(ranked: readonly McpSourceServers[], trust: FolderTrust): McpSourceServers[] {
  return [
    ...ranked.filter(entry => !sourceTrusted(entry.source, trust)),
    ...ranked.filter(entry => sourceTrusted(entry.source, trust)),
  ];
}

/** One open folder's merge: the user sources plus that folder's sources, each entry tagged with its scope. */
interface FolderMcpState {
  entries: McpServerEntry[];
  /** Names a source folded above `~/.damocles/mcp.json` wins in this folder, mapped to that source. */
  shadowingNames: ReadonlyMap<string, McpServerSource>;
  configErrors: McpConfigError[];
  localMcpUnignored: boolean;
}

/** The folder-scope batches read for one folder, before they are ranked among the user sources. */
interface FolderRead {
  target: FolderTarget;
  sources: McpSourceServers[];
  errors: McpConfigError[];
  /** False when a folder source exists but could not be read, so its server names are unknown. */
  complete: boolean;
  localMcpUnignored: boolean;
}

/**
 * The folder key whose disabled and enabled lists a folder's toggles live in: a chat worktree's folder keeps its project's, as
 * its working folder or open as a project itself (docs/invariants.md "Worktree chats", Ownership).
 */
function listKeyOfTarget(target: FolderTarget): string {
  const project = target.ownerKey === undefined ? worktreeProjectOf(target.fsPath) : undefined;
  return target.ownerKey ?? (project !== undefined ? folderKey(project) : target.key);
}

const FOLDER_WATCHED_FILES = [".mcp.json", LOCAL_MCP_RELATIVE_PATH, ".pi/mcp.json", ".gitignore"] as const;

/** Where a remote core's server runs, which its row's chip shows; the view names the host. */
const PLACEMENT_BY_SOURCE: Record<McpServerSource, McpServerPlacement> = {
  relayed: "client",
  codex: "host",
  claude: "host",
  pi: "host",
  "claude-local": "host",
  damocles: "host",
  "pi-project": "project",
  workspace: "project",
  "damocles-local": "project",
};

export class McpManager {
  private folderStates = new Map<string, FolderMcpState>();
  private configLoaded = false;
  private loadGeneration = 0;
  private userWatchers: FileWatcher[] = [];
  private readonly folderWatchers = new Map<string, FileWatcher[]>();
  private precedenceListener: Disposable | null = null;
  private toggleLock: Promise<void> = Promise.resolve();
  private onConfigChange?: () => void;
  private readonly platform: Platform;
  private readonly workspaceState: Memento;
  private readonly folders: () => readonly FolderTarget[];
  // a daemon's core: the relayed servers of every client, as the last load read them, by name
  private relayed = new Map<string, RelayedMcpServer>();
  private clientsListener: Disposable | null = null;
  private remoteAvailableListener: Disposable | null = null;

  constructor(platform: Platform, folders: () => readonly FolderTarget[]) {
    this.platform = platform;
    this.workspaceState = platform.state.workspace;
    this.folders = folders;
  }

  /**
   * A daemon's core holds the personal servers of every client, a detached one's included, so their tools stay eligible; a
   * turn reaches only those of the device it is pinned to (user-scope.ts userScopeReach).
   */
  private relayedSource(): readonly RelayedMcpServer[] {
    return this.platform.remote ? relayedUnion(this.platform.remote) : [];
  }

  /** On a daemon's core a device sees only the relayed servers it relays itself; every other row it sees. */
  private shownToDevice(entry: McpServerEntry): boolean {
    return entry.source !== "relayed" || this.deviceRelayed()?.some((server) => server.name === entry.name) === true;
  }

  /** The relayed servers of the device a post is built for (forEachDevice), else the acting one. */
  private deviceRelayed(): readonly RelayedMcpServer[] | undefined {
    const remote = this.platform.remote;
    const clientId = remote ? currentPin(remote).clientId : undefined;
    return clientId === undefined ? undefined : remote!.clients.mcp(clientId);
  }

  setOnConfigChange(callback: () => void): void {
    this.onConfigChange = callback;
  }

  /**
   * The user files Damocles, Codex or pi own are watched once; each open folder's files are watched by
   * `syncFolderWatchers`. A watcher only reaches outside the workspace when its pattern has a base path.
   *
   * The two `~/.claude*` files are deliberately not watched: Claude Code rewrites its global file
   * continuously, and each event here reloads every source and re-feeds every panel. Claude Code's
   * local scope lives in that same file; the panel's Reload config action picks a change there up.
   */
  setupWatcher(): void {
    if (this.userWatchers.length === 0) {
      this.userWatchers = [DAMOCLES_MCP_CONFIG_PATH, CODEX_CONFIG_PATH, PI_MCP_CONFIG_PATH].map(file =>
        this.watch(userConfigBase(file), path.dirname(file), path.basename(file)));
    }
    // The precedence breaks Claude-vs-Codex server name ties, which the loaded snapshot has already settled.
    this.precedenceListener ??= this.platform.settings.onDidChange(ASSET_SOURCE_PRECEDENCE_SETTING, () => {
      this.reload().catch(err => log("[McpManager] Reload after a source precedence change failed:", err));
    });
    // a daemon's core reloads when a client's relayed servers change the union, and re-sends the rows when only its own changed
    const remote = this.platform.remote;
    if (remote && !this.clientsListener) {
      this.clientsListener = remote.clients.onDidChange((change) => {
        if (change.topic !== "clientMcp" || change.clientId === undefined) return;
        if (JSON.stringify(change.before ?? []) === JSON.stringify(remote.clients.mcp(change.clientId) ?? [])) return;
        if (JSON.stringify(relayedUnion(remote)) === JSON.stringify([...this.relayed.values()])) {
          this.onConfigChange?.();
          return;
        }
        this.reload().catch(err => log("[McpManager] Reload after the relayed servers changed failed:", err));
      });
    }
    // this computer's desktop core shows each personal server's mark on its row
    if (relaysPersonalMcp(this.platform)) {
      this.remoteAvailableListener ??= this.platform.settings.onDidChange(MCP_REMOTE_AVAILABLE_SETTING, () => {
        this.reload().catch(err => log("[McpManager] Reload after the remote-available servers changed failed:", err));
      });
    }
    this.syncFolderWatchers();
  }

  /**
   * Watch `.mcp.json`, `.damocles/mcp.local.json`, `.pi/mcp.json` and `.gitignore` in every open folder and drop the
   * watchers of folders no longer open. `.gitignore` is watched because the leak warning is sampled on
   * load, so adding the line the panel asks for would otherwise change nothing on screen.
   */
  syncFolderWatchers(): void {
    const open = new Map(this.folders().filter(target => target.projectScope).map(target => [target.key, target]));
    for (const [key, watchers] of this.folderWatchers) {
      if (open.has(key)) continue;
      for (const watcher of watchers) watcher.dispose();
      this.folderWatchers.delete(key);
    }
    for (const [key, target] of open) {
      if (this.folderWatchers.has(key)) continue;
      // The local file is watched where localMcpConfigPath reads it: a worktree chat's is its project's (D34).
      this.folderWatchers.set(key, FOLDER_WATCHED_FILES.map(file => {
        const base = file === LOCAL_MCP_RELATIVE_PATH ? personalConfigRoot(target.fsPath) : target.fsPath;
        return this.watch(base, base, file);
      }));
    }
  }

  /** A folder add or remove changes which files are read and which user servers are visible anywhere. */
  async handleFoldersChanged(): Promise<void> {
    this.syncFolderWatchers();
    await this.reload();
  }

  // based at baseFolder, the file's scope root, so the watcher factory judges a link below it by the network rule (D10)
  private watch(baseFolder: string, base: string, glob: string): FileWatcher {
    const below = path.relative(baseFolder, base).split(path.sep).join("/");
    const watcher = this.platform.fileWatchers.watch(baseFolder, below === "" ? glob : `${below}/${glob}`);
    const fire = (): void => {
      this.reload().catch(err => log("[McpManager] Reload after a config file change failed:", err));
    };
    watcher.onDidCreate(fire);
    watcher.onDidChange(fire);
    watcher.onDidDelete(fire);
    return watcher;
  }

  private async reload(): Promise<void> {
    this.configLoaded = false;
    await this.loadConfig();
    this.onConfigChange?.();
  }

  dispose(): void {
    for (const watcher of this.userWatchers) watcher.dispose();
    this.userWatchers = [];
    this.precedenceListener?.dispose();
    this.precedenceListener = null;
    this.clientsListener?.dispose();
    this.clientsListener = null;
    this.remoteAvailableListener?.dispose();
    this.remoteAvailableListener = null;
    for (const watchers of this.folderWatchers.values()) {
      for (const watcher of watchers) watcher.dispose();
    }
    this.folderWatchers.clear();
  }

  private getUserDisabled(): string[] {
    const raw = this.workspaceState.get<unknown>(MCP_DISABLED_SERVERS_KEY, []);
    return Array.isArray(raw) ? raw.filter((name): name is string => typeof name === "string") : [];
  }

  /** Keyed by folder key. Lists of folders not open stay stored, so re-adding the folder restores them. */
  private getProjectDisabled(): Map<string, string[]> {
    const raw = this.workspaceState.get<unknown>(MCP_DISABLED_PROJECT_SERVERS_KEY, {});
    const lists = new Map<string, string[]>();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return lists;
    for (const [key, names] of Object.entries(raw)) {
      if (Array.isArray(names)) lists.set(key, names.filter((name): name is string => typeof name === "string"));
    }
    return lists;
  }

  private getUserEnabledOverride(): string[] {
    const raw = this.workspaceState.get<unknown>(MCP_ENABLED_SERVERS_KEY, []);
    return Array.isArray(raw) ? raw.filter((name): name is string => typeof name === "string") : [];
  }

  private getProjectEnabledOverride(): Map<string, string[]> {
    const raw = this.workspaceState.get<unknown>(MCP_ENABLED_PROJECT_SERVERS_KEY, {});
    const lists = new Map<string, string[]>();
    if (!isRecord(raw)) return lists;
    for (const [key, names] of Object.entries(raw)) {
      if (Array.isArray(names)) lists.set(key, names.filter((name): name is string => typeof name === "string"));
    }
    return lists;
  }

  /**
   * Every read-modify-write of either disabled list runs under `toggleLock`, so a toggle, a rename and
   * the one-time migration cannot interleave and lose one another's change.
   */
  private async withToggleLock(critical: () => Promise<void>): Promise<void> {
    const previousLock = this.toggleLock;
    let releaseLock: () => void;
    this.toggleLock = new Promise(resolve => { releaseLock = resolve; });

    try {
      await previousLock;
      await critical();
    } finally {
      releaseLock!();
    }
  }

  /**
   * Moved project folders' toggles go to their new folder keys (docs/invariants.md "Project relocation"): the disabled and
   * enabled lists and the split's progress. A key the new folder already has keeps its own (a merge). Idempotent.
   */
  async relocateFolders(pairs: ReadonlyArray<{ readonly from: string; readonly to: string }>): Promise<void> {
    const moves = pairs.map(({ from, to }) => [folderKey(from), folderKey(to)] as const).filter(([from, to]) => from !== to);
    if (moves.length === 0) return;
    const rekey = <T>(lists: Map<string, T>): boolean => {
      let changed = false;
      for (const [from, to] of moves) {
        const moved = lists.get(from);
        if (moved === undefined) continue;
        lists.delete(from);
        if (!lists.has(to)) lists.set(to, moved);
        changed = true;
      }
      return changed;
    };
    await this.withToggleLock(async () => {
      const disabled = this.getProjectDisabled();
      if (rekey(disabled)) await this.workspaceState.update(MCP_DISABLED_PROJECT_SERVERS_KEY, Object.fromEntries(disabled));
      const enabled = this.getProjectEnabledOverride();
      if (rekey(enabled)) await this.workspaceState.update(MCP_ENABLED_PROJECT_SERVERS_KEY, Object.fromEntries(enabled));
      const pending = readSplitPending(this.workspaceState.get<unknown>(MCP_DISABLED_SPLIT_PENDING_KEY));
      if (!pending) return;
      const decided = new Map(Object.entries(pending.decided));
      const migrated = new Map(pending.migratedFolders.map((key) => [key, true] as const));
      const decidedChanged = rekey(decided);
      if (!rekey(migrated) && !decidedChanged) return;
      await this.workspaceState.update(MCP_DISABLED_SPLIT_PENDING_KEY, { ...pending, migratedFolders: [...migrated.keys()], decided: Object.fromEntries(decided) });
    });
  }

  /** Record whether a server whose config says `enabled: false` is switched on here anyway. */
  private async setEnabledOverride(scope: "user" | "folder", folderKey: string, serverName: string, enabled: boolean): Promise<void> {
    await this.withToggleLock(async () => {
      if (scope === "user") {
        const names = new Set(this.getUserEnabledOverride());
        if (enabled) names.add(serverName);
        else names.delete(serverName);
        await this.workspaceState.update(MCP_ENABLED_SERVERS_KEY, [...names]);
        return;
      }
      const lists = this.getProjectEnabledOverride();
      const names = new Set(lists.get(folderKey) ?? []);
      if (enabled) names.add(serverName);
      else names.delete(serverName);
      if (names.size > 0) lists.set(folderKey, [...names]);
      else lists.delete(folderKey);
      await this.workspaceState.update(MCP_ENABLED_PROJECT_SERVERS_KEY, Object.fromEntries(lists));
    });
  }

  private async mutateUserDisabled(mutate: (disabled: Set<string>) => void): Promise<void> {
    await this.withToggleLock(async () => {
      const disabled = new Set(this.getUserDisabled());
      mutate(disabled);
      await this.workspaceState.update(MCP_DISABLED_SERVERS_KEY, [...disabled]);
    });
  }

  /**
   * Write a folder-scope toggle. While the split has not reached the folder, the name is also recorded
   * as decided there, so neither the pending pre-split names nor the split's later copy overrides it.
   */
  private async mutateProjectDisabled(folderKey: string, serverName: string, mutate: (disabled: Set<string>) => void): Promise<void> {
    await this.withToggleLock(async () => {
      const lists = this.getProjectDisabled();
      const disabled = new Set(lists.get(folderKey) ?? []);
      mutate(disabled);
      if (disabled.size > 0) lists.set(folderKey, [...disabled]);
      else lists.delete(folderKey);
      await this.workspaceState.update(MCP_DISABLED_PROJECT_SERVERS_KEY, Object.fromEntries(lists));

      const pending = readSplitPending(this.workspaceState.get<unknown>(MCP_DISABLED_SPLIT_PENDING_KEY));
      if (!pending || pending.migratedFolders.includes(folderKey)) return;
      const decided = new Set(pending.decided[folderKey] ?? []);
      if (decided.has(serverName)) return;
      decided.add(serverName);
      await this.workspaceState.update(MCP_DISABLED_SPLIT_PENDING_KEY, {
        ...pending,
        decided: { ...pending.decided, [folderKey]: [...decided] },
      });
    });
  }

  /**
   * One-time split of the pre-folder disabled list: each name stays disabled as a user-scope name and
   * is also copied into every open folder whose own files define it. Decided from the raw folder files
   * rather than the merge, because an untrusted fold lets a same-named user server win and granting
   * trust later would bring the folder's server up enabled. Union-only, and the flag is written last.
   *
   * A folder whose files could not be read is retried on a later load. The pending record keeps the
   * pre-split names, so a later user-scope disable is not copied, the folders already done, so a
   * re-enable there is not undone, and the names toggled in a pending folder, which are not copied
   * there. Returns that record while any folder is still pending.
   */
  private async migrateDisabledSplit(folderReads: readonly FolderRead[]): Promise<DisabledSplitPending | undefined> {
    if (this.workspaceState.get<boolean>(MCP_DISABLED_SPLIT_MIGRATED_KEY, false) === true) return undefined;
    let stillPending: DisabledSplitPending | undefined;
    await this.withToggleLock(async () => {
      if (this.workspaceState.get<boolean>(MCP_DISABLED_SPLIT_MIGRATED_KEY, false) === true) return;
      const pending = readSplitPending(this.workspaceState.get<unknown>(MCP_DISABLED_SPLIT_PENDING_KEY))
        ?? { names: this.getUserDisabled(), migratedFolders: [], decided: {} };
      const migrated = new Set(pending.migratedFolders);
      const lists = this.getProjectDisabled();
      let incomplete = false;
      for (const read of folderReads) {
        if (migrated.has(read.target.key)) continue;
        if (!read.complete) {
          incomplete = true;
          continue;
        }
        migrated.add(read.target.key);
        const defined = new Set(read.sources.flatMap(batch => [...Object.keys(batch.servers), ...Object.keys(batch.invalid)]));
        const copied = legacyNamesFor(pending, read.target.key).filter(name => defined.has(name));
        if (copied.length === 0) continue;
        lists.set(read.target.key, [...new Set([...(lists.get(read.target.key) ?? []), ...copied])]);
      }
      await this.workspaceState.update(MCP_DISABLED_PROJECT_SERVERS_KEY, Object.fromEntries(lists));
      if (incomplete) {
        stillPending = { ...pending, migratedFolders: [...migrated] };
        await this.workspaceState.update(MCP_DISABLED_SPLIT_PENDING_KEY, stillPending);
        return;
      }
      await this.workspaceState.update(MCP_DISABLED_SPLIT_MIGRATED_KEY, true);
      await this.workspaceState.update(MCP_DISABLED_SPLIT_PENDING_KEY, undefined);
    });
    return stillPending;
  }

  private isOpenFolder(folderKey: string): boolean {
    return this.folders().some(target => target.key === folderKey);
  }

  /** The folder's loaded merge. A key that is not an open folder is logged and gets nothing. */
  private stateFor(folderKey: string, caller: string): FolderMcpState | undefined {
    if (!this.isOpenFolder(folderKey)) {
      log("[McpManager] %s: %s is not an open folder; ignored", caller, folderKey);
      return undefined;
    }
    return this.folderStates.get(folderKey);
  }

  /**
   * Write the toggle to the list of the name's scope in that folder: a folder-scope entry goes to the
   * folder's project list, anything else to the window-wide user list. A config `enabled: false` is
   * overridden in workspace state, never by editing the config file, which another tool may own.
   */
  async setServerEnabled(folderKey: string, serverName: string, enabled: boolean): Promise<void> {
    if (!this.isOpenFolder(folderKey)) {
      log("[McpManager] setServerEnabled: %s is not an open folder; ignored", folderKey);
      return;
    }
    const toggle = (disabled: Set<string>): void => {
      if (enabled) disabled.delete(serverName);
      else disabled.add(serverName);
    };

    // Every user server has an entry in every folder, as a user entry or as the folder entry that owns
    // the name there, so a name with no entry is not this folder's to change.
    const entry = this.folderStates.get(folderKey)?.entries.find(e => e.name === serverName);
    if (!entry) {
      log("[McpManager] setServerEnabled: %s is not a server in %s; ignored", serverName, folderKey);
      return;
    }
    // Kept under the folder whose config says enabled:false, which for a worktree chat is its branch's, not its project's.
    if (entry.config?.enabled === false) await this.setEnabledOverride(entry.scope, folderKey, serverName, enabled);
    if (entry.scope === "folder") {
      await this.mutateProjectDisabled(this.listKeyOf(folderKey), serverName, toggle);
      // Re-read after the await: a reload may have installed a state read before this write landed.
      const current = this.folderStates.get(folderKey)?.entries.find(e => e.name === serverName && e.scope === "folder");
      if (current) current.enabled = enabled;
      return;
    }

    await this.mutateUserDisabled(toggle);
    for (const state of this.folderStates.values()) {
      for (const userEntry of state.entries) {
        if (userEntry.scope === "user" && userEntry.name === serverName) userEntry.enabled = enabled;
      }
    }
  }

  /**
   * Follow a rename in the user disabled list. Only `~/.damocles/mcp.json` servers can be renamed, and
   * they are user-scope. Without this a disabled server comes back enabled under its new name, which
   * for stdio means spawning a process the user deliberately switched off.
   */
  async carryDisabledServerThroughRename(oldName: string, newName: string): Promise<void> {
    if (oldName === newName) return;
    await this.mutateUserDisabled(disabled => {
      if (!disabled.delete(oldName)) return;
      disabled.add(newName);
    });
    await this.mutateUserEnabledOverride(names => {
      if (!names.delete(oldName)) return;
      names.add(newName);
    });
  }

  /**
   * Drop a deleted `~/.damocles/mcp.json` server from the user disabled list and enabled overrides, so
   * re-adding the same name later is not decided by a choice about a server that no longer exists.
   */
  async pruneDisabledServer(name: string): Promise<void> {
    await this.mutateUserDisabled(disabled => { disabled.delete(name); });
    await this.mutateUserEnabledOverride(names => { names.delete(name); });
  }

  private async mutateUserEnabledOverride(mutate: (names: Set<string>) => void): Promise<void> {
    await this.withToggleLock(async () => {
      const names = new Set(this.getUserEnabledOverride());
      mutate(names);
      await this.workspaceState.update(MCP_ENABLED_SERVERS_KEY, [...names]);
    });
  }

  /**
   * What a panel in `folderKey` should connect. Gated by the master `damocles.mcp.enabled` switch (M6:
   * off means none, so disabling tears down live connections) and by workspace trust (M3: servers from
   * a file in the working tree are withheld while that file is untrusted). The trust test is
   * `REPO_AUTHORED_BY_SOURCE`, read live: `claude-local` is folder-scope but written in `~/.claude.json`,
   * so a repository had no hand in it. This is the single chokepoint feeding the live MCP clients.
   */
  getEnabledServers(folderKey: string): McpScope {
    const relayed = this.platform.remote ? { relayed: [...this.relayed.keys()] } : {};
    if (!this.isMasterEnabled()) return { userUnion: {}, userVisible: [], folder: {}, ...relayed };
    const userUnion = this.userUnion();
    const state = this.stateFor(folderKey, "getEnabledServers");
    if (!state) return { userUnion, userVisible: [], folder: {}, ...relayed };

    const target = this.folders().find(candidate => candidate.key === folderKey)!;
    const trust = this.folderTrust(folderKey);
    const enabled = state.entries.filter(isLoadable);
    return {
      userUnion,
      userVisible: enabled.filter(entry => entry.scope === "user").map(entry => entry.name),
      folder: Object.fromEntries(
        enabled
          .filter(entry => entry.scope === "folder")
          .filter(entry => sourceTrusted(entry.source, trust))
          .map(entry => [entry.name, serverSpec(entry, entry.config!, target.fsPath, trust.project)]),
      ),
      ...relayed,
    };
  }

  /** Enabled user-scope servers visible in at least one open folder; one connection each, window-wide. */
  private userUnion(): Record<string, McpServerSpec> {
    const union = new Map<string, McpServerSpec>();
    for (const target of this.folders()) {
      for (const entry of this.folderStates.get(target.key)?.entries ?? []) {
        // A user server is shared by every folder, so its relative paths resolve against the home directory.
        if (entry.scope !== "user" || !isLoadable(entry)) continue;
        const relay = entry.source === "relayed" ? this.relayed.get(entry.name) : undefined;
        union.set(entry.name, { ...serverSpec(entry, entry.config!, homedir(), true), ...(relay ? { relay } : {}) });
      }
    }
    return Object.fromEntries(union);
  }

  private isMasterEnabled(): boolean {
    return this.platform.settings.get<boolean>("damocles.mcp.enabled", true);
  }

  /** A server from a working-tree file, withheld from connecting because that file is untrusted (M3). */
  private isUntrustedRepoServer(entry: McpServerEntry, trust: FolderTrust): boolean {
    return !sourceTrusted(entry.source, trust);
  }

  private folderTrust(folderKey: string): FolderTrust {
    const target = this.folders().find(candidate => candidate.key === folderKey);
    return target === undefined ? UNTRUSTED : this.targetTrust(target);
  }

  // The personal file is personalConfigRoot's, a worktree chat's project's (D34).
  private targetTrust(target: FolderTarget): FolderTrust {
    const project = this.isTargetTrusted(target);
    return { project, local: project && personalFilesTrusted((folder) => this.platform.trust.isTrusted(folder), target.fsPath) };
  }

  // Rule 8: a worktree chat's working folder is trusted exactly when its owner project is.
  private isTargetTrusted(target: FolderTarget): boolean {
    if (target.ownerKey === undefined) return this.platform.trust.isTrusted(target.fsPath);
    const owner = this.folders().find(candidate => candidate.key === target.ownerKey);
    return owner !== undefined && this.platform.trust.isTrusted(owner.fsPath);
  }

  // A worktree chat's toggles are its project's, so they outlive the working folder's registration.
  private listKeyOf(folderKey: string): string {
    const target = this.folders().find(candidate => candidate.key === folderKey);
    return target ? listKeyOfTarget(target) : folderKey;
  }

  /**
   * The scopes a per-tool exposure can be saved to from a panel in `folderKey`, lowest first. Project
   * and local apply only in a trusted folder with a project layer. The settings store writes them for
   * the window's project (`windowSettingsProject`), which refuses an untrusted project and is none on a
   * daemon's core, so that folder must exist and be trusted too. Local is offered only where the host
   * keeps a local settings file (`scopeFile`), which VS Code does not. A daemon's core saves exposure only to its host's
   * machine settings, from the settings overlay's host tab.
   */
  toolExposureScopes(folderKey: string): McpToolExposureScope[] {
    if (this.platform.remote) return ["machine"];
    const target = this.folders().find(candidate => candidate.key === folderKey);
    if (!target?.projectScope || !this.isTargetTrusted(target)) return ["user"];
    const writeTarget = windowSettingsProject(this.platform);
    if (writeTarget === undefined || !this.platform.trust.isTrusted(writeTarget)) return ["user"];
    return this.platform.settings.scopeFile("local") === undefined ? ["user", "project"] : ["user", "project", "local"];
  }

  getServersForUI(folderKey: string): McpServerStatusInfo[] {
    const state = this.stateFor(folderKey, "getServersForUI");
    const trust = this.folderTrust(folderKey);
    return (state?.entries ?? []).filter(entry => this.shownToDevice(entry)).map(entry => {
      const status = !entry.enabled ? "disabled" : entry.error ? "failed" : "idle";
      const info = this.toStatusInfo(entry, status);
      if (this.isUntrustedRepoServer(entry, trust)) info.untrusted = true;
      return info;
    });
  }

  /** The source of the user-scope server of that name, from any open folder, so a folder's same-named server does not hide it. */
  userServerSource(name: string): McpServerSource | undefined {
    for (const target of this.folders()) {
      const entry = this.folderStates.get(target.key)?.entries.find(candidate => candidate.scope === "user" && candidate.name === name && isLoadable(candidate));
      if (entry) return entry.source;
    }
    return undefined;
  }

  getConfigLoaded(): boolean {
    return this.configLoaded;
  }

  /** Config files that exist but could not be used: the user files and this folder's own. */
  getConfigErrors(folderKey: string): McpConfigError[] {
    return [...(this.stateFor(folderKey, "getConfigErrors")?.configErrors ?? [])];
  }

  /**
   * The namespace keys (`mcpServerNamespaceKey`) a source folded above `~/.damocles/mcp.json` holds in
   * `folderKey`, mapped to that source. The write path refuses a name with one of these keys for a panel
   * in that folder, where the written server would be hidden. Read off the folder's actual fold, so an
   * untrusted folder's demoted files refuse nothing.
   */
  getShadowingServerNames(folderKey: string): ReadonlyMap<string, McpServerSource> {
    return this.stateFor(folderKey, "getShadowingServerNames")?.shadowingNames ?? new Map();
  }

  /**
   * True when `<folder>/.damocles/mcp.local.json` exists and git is not ignoring it, so the credentials
   * it may hold are one `git add` away from being published. Sampled during `loadConfig()`.
   */
  getLocalMcpUnignored(folderKey: string): boolean {
    return this.stateFor(folderKey, "getLocalMcpUnignored")?.localMcpUnignored ?? false;
  }

  /**
   * Move per-tool MCP disables from `damocles.tools.disabled` (legacy `mcp__<prefix>__<tool>` names) into
   * `damocles.mcp.toolExposure` as `off`, at the scope the entry came from. Prefixes are rebuilt with the
   * legacy algorithm over the servers the legacy managers held, as `legacyToCurrentToolNames` does: the
   * enabled user servers, then each folder's enabled servers with the prefixes of the user servers
   * visible there reserved. Repository-authored servers whose file is untrusted take no part, and nothing
   * moves while any config file is unreadable. Only an entry naming exactly one server and differing
   * from that tool's current name moves: `damocles.tools.disabled` still matches current names exactly,
   * so the rest stay, and a server absent for now migrates when it appears. Project scope is left alone:
   * it is the repository's committed file.
   */
  private async migrateDisabledMcpTools(folderStates: ReadonlyMap<string, FolderMcpState>, trustByKey: ReadonlyMap<string, FolderTrust>): Promise<void> {
    const enabledByFolder = [...folderStates].map(([key, state]) => ({
      user: state.entries.filter(entry => entry.scope === "user" && isLoadable(entry)).map(entry => entry.name),
      folder: state.entries
        .filter(entry => entry.scope === "folder" && isLoadable(entry) && sourceTrusted(entry.source, trustByKey.get(key)!))
        .map(entry => entry.name),
    }));
    const userPrefixes = legacyServerPrefixMap([...new Set(enabledByFolder.flatMap(names => names.user))]);
    const serversByPrefix = new Map<string, Set<string>>();
    const addPrefixes = (prefixes: Map<string, string>): void => {
      for (const [server, prefix] of prefixes) {
        const servers = serversByPrefix.get(prefix) ?? new Set<string>();
        servers.add(server);
        serversByPrefix.set(prefix, servers);
      }
    };
    addPrefixes(userPrefixes);
    for (const names of enabledByFolder) {
      const reserved = new Set(names.user.flatMap(name => {
        const prefix = userPrefixes.get(name);
        return prefix === undefined ? [] : [prefix];
      }));
      addPrefixes(legacyServerPrefixMap(names.folder, reserved));
    }

    for (const scope of MIGRATABLE_SCOPES) {
      await serializeSettingWrite(async () => {
        const disabledInspection = this.platform.settings.inspect<unknown>("damocles.tools.disabled");
        const list = scope === "user" ? disabledInspection.userValue : disabledInspection.localValue;
        if (!Array.isArray(list)) return;
        const exposureInspection = this.platform.settings.inspect<unknown>(MCP_TOOL_EXPOSURE_SETTING);
        const exposureValue = scope === "user" ? exposureInspection.userValue : exposureInspection.localValue;
        const exposure: McpToolExposureMap = isRecord(exposureValue) ? structuredClone(exposureValue as McpToolExposureMap) : {};
        const kept: unknown[] = [];
        let moved = 0;
        for (const item of list) {
          const parsed = typeof item === "string" ? parseLegacyMcpToolName(item) : null;
          const servers = parsed ? serversByPrefix.get(parsed.prefix) : undefined;
          const [server] = servers ?? [];
          if (!parsed || !servers || servers.size !== 1 || createMcpToolName(server!, parsed.tool) === item) {
            kept.push(item);
            continue;
          }
          exposure[server!] = { ...(isRecord(exposure[server!]) ? exposure[server!] : {}), [parsed.tool]: "off" };
          moved++;
        }
        if (moved === 0) return;
        // The exposure lands before the disabled entries leave, so an interrupted migration never re-enables a tool.
        await this.platform.settings.update(MCP_TOOL_EXPOSURE_SETTING, exposure, scope);
        await this.platform.settings.update("damocles.tools.disabled", kept, scope);
        log("[McpManager] moved %d per-tool MCP disables into %s at %s scope", moved, MCP_TOOL_EXPOSURE_SETTING, scope);
      });
    }
  }

  async loadConfig(): Promise<void> {
    // Three independent triggers reach this method: the panel write path, the file watchers and
    // session startup. Without a generation stamp an older run can finish last and install a staler
    // snapshot, which disconnects servers because `getEnabledServers()` feeds the live MCP clients.
    const generation = ++this.loadGeneration;

    // One knob governs every Claude-vs-Codex tie-break, so assets and MCP can never disagree about it.
    const precedence = getAssetSourcePrecedence();
    const targets = [...this.folders()];
    const trustByKey = new Map(targets.map(target => [target.key, this.targetTrust(target)]));
    const projectTargets = targets.filter(target => target.projectScope);

    await migrateOwnedFile(DAMOCLES_MCP_CONFIG_PATH);
    const [global, fileReads] = await Promise.all([
      readGlobalMcpSources(projectTargets.map(target => target.fsPath), this.platform.notifications),
      Promise.all(projectTargets.map(target => this.readFolderFiles(target, trustByKey.get(target.key)!))),
    ]);
    const relayedSource = this.relayedSource();
    const relayedBatch: McpSourceServers = {
      source: "relayed",
      servers: Object.fromEntries(relayedSource.map(server => [server.name, relayedServerConfig(server)])),
      invalid: {},
    };

    const folderReads: FolderRead[] = fileReads.map(read => ({
      ...read,
      sources: [...read.sources, { source: "claude-local", ...global.claudeLocal.get(read.target.fsPath)! }],
      complete: read.complete && !global.claudeLocalUnreadable,
    }));
    // The migrations are per project; a worktree chat's working folder shares its project's lists.
    const pendingSplit = await this.migrateDisabledSplit(folderReads.filter(read => listKeyOfTarget(read.target) === read.target.key));

    const userDisabled = new Set(this.getUserDisabled());
    const projectDisabled = this.getProjectDisabled();
    const userEnabledOverride = new Set(this.getUserEnabledOverride());
    const projectEnabledOverride = this.getProjectEnabledOverride();
    const readsByKey = new Map(folderReads.map(read => [read.target.key, read]));
    const folderStates = new Map<string, FolderMcpState>();
    for (const target of targets) {
      // The home target of a window with no folder open has no project files, only user servers.
      const read = readsByKey.get(target.key);
      const ranked = orderMcpSources([relayedBatch, ...global.sources, ...(read?.sources ?? [])], precedence);
      const folded = demoteRepoAuthored(ranked, trustByKey.get(target.key)!);
      // A folder the split has not reached yet still honours every pre-split name, so nothing disabled
      // before the upgrade connects while its files are unreadable.
      const listKey = listKeyOfTarget(target);
      const folderDisabled = new Set(projectDisabled.get(listKey) ?? []);
      if (pendingSplit && !pendingSplit.migratedFolders.includes(listKey)) {
        for (const name of legacyNamesFor(pendingSplit, listKey)) folderDisabled.add(name);
      }
      // A working folder takes its project's overrides and its own, each kept against the config it was set for.
      const folderEnabledOverride = new Set([...(projectEnabledOverride.get(listKey) ?? []), ...(projectEnabledOverride.get(target.key) ?? [])]);
      const entries = mergeMcpEntries(
        folded,
        { user: userDisabled, folder: folderDisabled },
        { user: userEnabledOverride, folder: folderEnabledOverride },
      );
      const shadowingSources = sourcesFoldedAbove("damocles", folded);
      folderStates.set(target.key, {
        entries,
        shadowingNames: new Map(
          entries.filter(entry => shadowingSources.has(entry.source)).map(entry => [mcpServerNamespaceKey(entry.name), entry.source]),
        ),
        configErrors: [...global.errors, ...(read?.errors ?? [])],
        localMcpUnignored: read?.localMcpUnignored ?? false,
      });
    }
    if (generation !== this.loadGeneration) return;
    this.folderStates = folderStates;
    this.relayed = new Map(relayedSource.map(server => [server.name, server]));
    this.configLoaded = true;
    // Queued on the toggle lock but not awaited, so a load never waits behind a slow toggle write.
    void this.pruneStaleEnabledOverrides(folderStates).catch(err => log("[McpManager] Pruning stale enabled overrides failed:", err));
    if (folderReads.every(read => read.complete) && global.errors.length === 0) {
      const projectStates = new Map([...folderStates].filter(([key]) => targets.some(target => target.key === key && listKeyOfTarget(target) === key)));
      await this.migrateDisabledMcpTools(projectStates, trustByKey);
    }
  }

  /**
   * Drop the enabled overrides of servers whose config no longer says `enabled: false`, so a later
   * `enabled: false` in that config applies again. Each folder list is judged by the config of the folder it is
   * kept under; a server absent from this load, a folder not loaded included, keeps its override.
   */
  private async pruneStaleEnabledOverrides(folderStates: ReadonlyMap<string, FolderMcpState>): Promise<void> {
    const configAllows = (entry: McpServerEntry): boolean => entry.config !== null && entry.config.enabled !== false;
    const states = [...folderStates.values()];
    await this.withToggleLock(async () => {
      const user = this.getUserEnabledOverride();
      const keptUser = user.filter(name => !states.some(state => state.entries.some(e => e.scope === "user" && e.name === name && configAllows(e))));
      if (keptUser.length !== user.length) await this.workspaceState.update(MCP_ENABLED_SERVERS_KEY, keptUser);

      const lists = this.getProjectEnabledOverride();
      let changed = false;
      for (const [key, names] of lists) {
        const entries = folderStates.get(key)?.entries ?? [];
        const kept = names.filter(name => !entries.some(e => e.scope === "folder" && e.name === name && configAllows(e)));
        if (kept.length === names.length) continue;
        changed = true;
        if (kept.length > 0) lists.set(key, kept);
        else lists.delete(key);
      }
      if (changed) await this.workspaceState.update(MCP_ENABLED_PROJECT_SERVERS_KEY, Object.fromEntries(lists));
    });
  }

  /**
   * One folder's working-tree files. Asking git runs the repository's own `.git/config`, and
   * `core.fsmonitor` in it is a command git executes, so git is asked in the personal file's folder
   * only while that file is trusted. `.pi/mcp.json` is read only in a trusted folder, as pi does, and
   * the owned-file migration never rewrites a local file an untrusted repository may have supplied.
   */
  private async readFolderFiles(target: FolderTarget, trust: FolderTrust): Promise<FolderRead> {
    const localFile = localMcpConfigPath(target.fsPath);
    if (trust.local) await migrateOwnedFile(localFile);
    // each with its scope root: the folder, or for the local file the folder it is read from
    const files: readonly (readonly [McpServerSource, string, string])[] = [
      ["workspace", workspaceMcpConfigPath(target.fsPath), target.fsPath],
      ...(trust.project ? [["pi-project", piProjectMcpConfigPath(target.fsPath), target.fsPath] as const] : []),
      ["damocles-local", localFile, personalConfigRoot(target.fsPath)],
    ];
    const [reads, localMcpUnignored] = await Promise.all([
      Promise.all(files.map(async ([source, file, base]) => ({ source, read: await readMcpConfigFile(file, base, this.platform.notifications) }))),
      trust.local ? isLocalMcpFileUnignored(target.fsPath) : false,
    ]);
    return {
      target,
      sources: reads.map(({ source, read }) => sourceBatch(source, read)),
      errors: reads.flatMap(({ read }) => (read.error ? [read.error] : [])),
      complete: reads.every(({ read }) => read.error === null),
      localMcpUnignored,
    };
  }

  buildRuntimeStatus(folderKey: string, sdkStatuses: McpServerStatusInfo[]): McpServerStatusInfo[] {
    const statusMap = new Map(sdkStatuses.map(s => [s.name, s]));
    const state = this.stateFor(folderKey, "buildRuntimeStatus");
    const trust = this.folderTrust(folderKey);
    const deviceRelayed = this.deviceRelayed();
    return (state?.entries ?? []).filter(entry => this.shownToDevice(entry)).map(entry => {
      const sdkServer = statusMap.get(entry.name);
      const untrusted = this.isUntrustedRepoServer(entry, trust);
      const status = untrusted
        ? "disabled"
        : entry.enabled
          ? (sdkServer?.status as McpServerStatusInfo["status"]) || "pending"
          : "disabled";
      const info = this.toStatusInfo(entry, entry.error && status !== "disabled" ? "failed" : status);
      if (untrusted) info.untrusted = true;
      if (entry.error) return info;
      if (sdkServer?.serverInfo) info.serverInfo = sdkServer.serverInfo;
      if (sdkServer?.error && !untrusted) info.error = sdkServer.error;
      if (sdkServer?.errorInfo && !untrusted) info.errorInfo = sdkServer.errorInfo;
      if (sdkServer?.stderrTail && !untrusted) info.stderrTail = sdkServer.stderrTail;
      if (sdkServer?.description && info.description === undefined) info.description = sdkServer.description;
      if (sdkServer?.tools) info.tools = sdkServer.tools as McpToolInfo[];
      // two devices may relay one name with different tools; each sees its own
      const own = entry.source === "relayed" ? deviceRelayed?.find(server => server.name === entry.name) : undefined;
      if (own && info.tools) info.tools = info.tools.filter(tool => own.tools.some(candidate => candidate.name === tool.name));
      if (sdkServer?.hasResources !== undefined) info.hasResources = sdkServer.hasResources;
      if (sdkServer?.resourceExposure) info.resourceExposure = sdkServer.resourceExposure;
      if (sdkServer?.resourceExposureSource) info.resourceExposureSource = sdkServer.resourceExposureSource;
      if (sdkServer?.configResourceExposure) info.configResourceExposure = sdkServer.configResourceExposure;
      if (entry.enabled && !untrusted && sdkServer?.supportsOAuth) info.supportsOAuth = true;
      return info;
    });
  }

  private toStatusInfo(entry: McpServerEntry, status: McpServerStatusInfo["status"]): McpServerStatusInfo {
    const info: McpServerStatusInfo = { name: entry.name, status, enabled: entry.enabled };
    if (entry.source) info.source = entry.source;
    if (this.platform.remote) info.placement = PLACEMENT_BY_SOURCE[entry.source];
    else if (relaysPersonalMcp(this.platform) && RELAYABLE_SOURCES.has(entry.source)) info.remoteAvailable = remoteAvailableNames(this.platform.settings).includes(entry.name);
    if (entry.readonly !== undefined) info.readonly = entry.readonly;
    if (entry.error) {
      info.error = verbatim(entry.error.message);
      info.errorInfo = entry.error.errorInfo;
    }
    const description = serverDescriptionLine(entry.config?.description);
    if (description) info.description = description;
    // The edit form has nothing else to pre-populate from, so a Damocles-owned definition is sent
    // whenever the form can represent it losslessly, which is exactly when the write path would take
    // it back. Everything else is withheld, so Edit cannot destroy a definition it cannot show.
    //
    // Copied rather than aliased: the same object sits in the folder merge and is handed to
    // `setMcpServers()`, so an in-extension consumer mutating what it received here would corrupt the
    // definition feeding the spawn chokepoint.
    if (entry.source === "damocles" && entry.config && isFormEditableMcpServerConfig(entry.config)) {
      info.editableConfig = { ...entry.config };
    }
    return info;
  }
}

/**
 * Every client's relayed servers by name, sorted: a name two devices relay takes each tool from the first device (by id)
 * that lists it, offers resources when either does, and waits the longer timeout.
 */
function relayedUnion(remote: RemoteHost): RelayedMcpServer[] {
  const byName = new Map<string, RelayedMcpServer>();
  for (const clientId of [...remote.clients.mcpClients()].sort()) {
    for (const server of remote.clients.mcp(clientId) ?? []) {
      const held = byName.get(server.name);
      if (!held) {
        byName.set(server.name, server);
        continue;
      }
      const timeoutMs = held.timeoutMs !== undefined && server.timeoutMs !== undefined ? Math.max(held.timeoutMs, server.timeoutMs) : held.timeoutMs ?? server.timeoutMs;
      byName.set(server.name, {
        ...held,
        tools: [...held.tools, ...server.tools.filter(tool => !held.tools.some(own => own.name === tool.name))],
        resources: held.resources || server.resources,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
    }
  }
  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** An enabled entry that can connect: it passed validation and no other server's name took its tools. */
function isLoadable(entry: McpServerEntry): boolean {
  return entry.enabled && entry.config !== null && entry.error === undefined;
}

function serverSpec(entry: McpServerEntry, config: McpServerConfig, baseDir: string, trusted: boolean): McpServerSpec {
  const valueFormat = VALUE_FORMAT_BY_SOURCE[entry.source];
  return {
    config: resolveStdioPaths(config, baseDir, valueFormat),
    valueFormat,
    folderScoped: MCP_SCOPE_BY_SOURCE[entry.source] === "folder",
    trusted,
  };
}

/** The owned-file migration fails only on IO; the read that follows reports the file as today. */
async function migrateOwnedFile(file: string): Promise<void> {
  try {
    await migrateOwnedMcpFile(file);
  } catch (err) {
    if (!(err instanceof McpWriteError)) throw err;
    log("[McpManager] %s could not be migrated (%s); it is read as written", file, err.info.code);
  }
}
