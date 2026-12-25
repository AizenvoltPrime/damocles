import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { folderKeyOn } from '../../../core/workspace-folders/folder-key';
import { isAbsoluteOn, pathFor, projectKeyOf } from '../../../shared/project-location';
import { isRelativeFilePath } from '../../../shared/relative-path';
import {
  CLOCK_SKEW_WARN_MS,
  MAX_DEVICE_NAME_LENGTH,
  MAX_HELD_MEMORY_QUEUES,
  MAX_HOST_DEVICES,
  MAX_OVERLAY_ITEMS,
  MAX_OVERLAY_LABEL_LENGTH,
  MAX_SSH_CONFIG_ALIASES,
  OVERLAY_CHANNELS,
  type ConnectStartResult,
  type ConnectTarget,
  type HeldMemoryQueue,
  type HeldMemoryResult,
  type HostCardInfo,
  type HostUpdateAction,
  type HostDevice,
  type HostNotice,
  type HostOperations,
  type HostParseResult,
  type HostRun,
  type InstallFolderResult,
  type LingerResult,
  type NameCheck,
  type OverlayAnswer,
  type OverlayRect,
  type OverlayRequest,
  type PasswordlessFailureCode,
  type PasswordlessNoticeCode,
  type PasswordlessRemoveState,
  type PasswordlessOldKey,
  type PasswordlessResult,
  type PasswordlessRun,
  type PasswordlessStep,
  type PasswordlessStepState,
  type RemoteBrowseResult,
  type RemoteHostEntry,
  type RemovalInfo,
  MAX_SHARED_KEY_HOSTS,
  type RemoveServerOptions,
  type RemoveServerResult,
  type ServerRemovalRun,
  type HostSettingChange,
  type RemovalRun,
  type RunPrompt,
  type WslConversionRun,
  type WslDistroInfo,
  type ContainerFolderPick,
  type ContainerHostInfo,
  type ContainerListResult,
  type ContainerRebuildRun,
  type ContainerState,
  type RunningContainer,
  type FolderRepairMode,
  type FolderRepairResult,
  type FolderRepairRun,
  FOLDER_REPAIR_STEPS,
  type KeyReplacementBatch,
  type KeyReplacementRow,
  type KeyReplacementState,
  type KeyReplacementStep,
  type OldKeyResult,
  type PasswordlessRemoval,
} from '../../preload/overlay-channels';
import { shellQuote, StageParameterError } from './bootstrap/quote';
import { carryRepair, type RepairHistory } from '../../../core/private-home';
import { connectRepaired, makePrivateRead, makePrivateWrite, refusalEvidence, type ConnectRepairedDeps } from './make-private';
import type { InstallKeyResult, RemoveKeyResult } from '../../daemon/control-messages';
import { removeServer, runRemovalStage, type RemovedKey, type RemoveServerDeps } from './remove-server';
import type { ProjectConnection, ReopenInContainerResult, ShellHost } from '../../preload/shell-channels';
import type { ConnectFailure } from '../../../shared/connect-failure';
import type { HostUpdate } from '../../../shared/host-update';
import type { HostLatency, HostReconnect, HostRemoved } from '../../../shared/host-connection';
import type { Project } from '../../local-services/confine';
import type { ProjectWorkspace } from '../../workspace/project-workspace';
import type { LiveTerminal } from '../../workspace/terminal/terminal-backend';
import { NOT_RESPONDING_FEATURE, type RemoteConnection } from './connection';
import type { ConnectActions } from './connect-channels';
import { hostConnection, type RemoteConnections } from './connections';
import { parseConnectDistros, parseConnectHosts, parseConnectRequest, parseConnectStep, parseHostEntries } from '../overlay';
import { canForwardAgent, destinationLabel, devcontainerNameSource, forwardsAgent, hostOs, KEY_ENTRY, linesOf, prefillHostName, type ContainerHostRecord, type HostRecord, type HostStore, type InstalledKey, type SshHostDestination, type SshHostRecord } from './host-store';
import type { ContainerEngine } from '../../daemon/container-values';
import { attachKey, devcontainerKey } from './containers/container-key';
import { unsharedDataFolder } from './containers/container-connect';
import type { ContainerSide } from './containers/container-side';
import { shownMessage } from './containers/devcontainer-output';
import { parseInspect, parsePs } from './containers/docker-ps';
import { INITIAL_REBUILD, rebuildContainer, type RebuildResult } from './containers/rebuild-container';
import type { WslListResult } from './wsl/wsl-list';
import type { DistroListing } from './wsl/wsl-transport';
import { convertToWsl2, INITIAL_CONVERSION, type ConversionDeps, type ConversionResult } from './wsl/convert-to-wsl2';
import { shutDownNow } from './app-update-flow';
import { checkSavedAddress, deleteRemovedKey, deleteSharedKey, derivedPublicKey, HostNotConnectedError, hostKeyFile, isSafeAlias, isSharedKeyFile, oldLinesOf, ownKeyEntry, removeOldLine, setUpPasswordless, sharedKeyFile, SshConnectError, sshUser, type KeySetupDeps, type KeySetupOutcome, type OldLine, type PasswordlessReport, type SshDestination, type SshParseResult } from './ssh';

/** A connected host's held memory queues as its core lists them, and Deliver here and Discard of one; false: no longer held. */
export interface HeldMemoryHost {
  queues(): readonly HeldMemoryQueue[];
  deliver(queueId: string): Promise<boolean>;
  discard(queueId: string): Promise<boolean>;
}

export interface RemoteHostsDeps {
  readonly store: HostStore;
  // undefined while the host is not connected or its daemon holds no queues (it lacks user.memory.heldQueues)
  readonly heldMemory: (authorityKey: string) => HeldMemoryHost | undefined;
  readonly connections: RemoteConnections;
  readonly state: (authorityKey: string) => ProjectConnection;
  // the reconnect loop's phase while the authority is away, and its latest round trips
  readonly reconnect: (authorityKey: string) => HostReconnect | undefined;
  readonly latency: (authorityKey: string) => HostLatency | undefined;
  // the card's notice once the host's watcher ran out of inotify watches for a project on this connection
  readonly watchLimit: (authorityKey: string) => HostNotice | undefined;
  // the card's notice once this connection's daemon named other machines running Damocles in its home
  readonly sharedHome: (authorityKey: string) => HostNotice | undefined;
  readonly connection: (authorityKey: string) => RemoteConnection | undefined;
  readonly workspace: (authorityKey: string) => ProjectWorkspace | undefined;
  // this window's terminals: whether open can give a host's terminal a tab, opening it, and the ids of those whose terminal
  // host does not answer
  readonly terminals: {
    canOpen(authorityKey: string, terminal: LiveTerminal): boolean;
    open(authorityKey: string, id: string): Promise<void>;
    notResponding(authorityKey: string): readonly string[];
  };
  // the projects main lists on the host: key, native folder and folder key
  readonly projects: (hostId: string) => ReadonlyArray<{ readonly key: string; readonly fsPath: string; readonly folderKey: string }>;
  // the folders a remote core's picker is confined to: the authority's projects first, then their live chat worktrees
  readonly pickRoots: (authorityKey: string) => readonly Project[];
  // an authority's name as this computer's host store names it
  readonly hostName: (authorityKey: string) => string;
  // the authority's pending server switch, or this app being too old for it
  readonly update: (authorityKey: string) => HostUpdate | undefined;
  // the card's notice while an older daemon this app uses as it is serves other computers on this connection
  readonly serverInUse: (authorityKey: string) => HostNotice | undefined;
  // the app's updater runs, so the card's Update section and the shell's update strip offer Check for updates
  readonly canCheckForUpdates: () => boolean;
  // the card's Update section: a switch rejects while none is pending, Check for updates while the updater is off
  readonly updateAction: (hostId: string, action: HostUpdateAction) => Promise<void>;
  // End terminal host's question, naming the terminals it ends; true: the user confirmed
  readonly confirmEndTerminalHost: (hostId: string, titles: readonly string[]) => Promise<boolean>;
  // the ssh parser's verdict on "+ New host" input
  readonly parse: (input: string) => SshParseResult;
  // Host aliases of the user's ssh config, wildcards skipped
  readonly sshConfigAliases: () => Promise<readonly string[]>;
  // the install folder rule stage 1 applies
  readonly validInstallFolder: (folder: string) => boolean;
  // adds the folder as a project (asking trust as any new project does) or selects the project it already is
  readonly addProject: (hostId: string, folder: string) => Promise<string>;
  readonly showLogs: (hostId: string) => Promise<void>;
  readonly writeClipboard: (text: string) => void;
  // the Connect dialog: undefined while no window holds an overlay
  // shown: the request is on screen; an aborted signal withdraws this request alone
  readonly overlay: () => { request(request: OverlayRequest, shown?: () => void, signal?: AbortSignal): Promise<OverlayAnswer>; send(channel: string, payload: unknown): void; isOpen(kind: 'connect' | 'settings' | 'replaceKeys'): boolean } | undefined;
  // a host's name or color changed: the shell, chat pages and notifications follow
  readonly renamed: (hostId: string, previousName: string) => void;
  // the host's policy (default mode, YOLO, agent forwarding) changed: every attach of it hears its new clientPolicy
  readonly policyChanged: (hostId: string) => void;
  // a change that only a new ssh session applies (agent forwarding): Damocles' master ends and the host connects again
  readonly reconnectFresh: (hostId: string) => Promise<void>;
  // the host's remembered ssh answers go (Remember password turned off, Forget host)
  readonly deleteRememberedSecrets: (hostId: string) => Promise<void>;
  // everything else this computer keeps of a forgotten host: its update flow, Damocles' master connection, its session mirror
  // once its sync settled, browser profile, remote-state.json entries, and its own key pair once setupSettled, which a setup
  // under way could still generate
  readonly forgetLocalData: (hostId: string, setupSettled: Promise<void>) => Promise<void>;
  // Forget host's Save, Don't Save or Cancel for the hosts' unsaved editor text, asked while they are still connected; what
  // closes their tabs once they are forgotten, or undefined when the user cancelled
  readonly confirmCloseTabs: (hostIds: readonly string[]) => Promise<(() => void) | undefined>;
  // the host connects no more until asked: its reconnect loop stops, its attempt in flight ends and its connection closes;
  // settles once the attempt it ended settled, never rejecting
  readonly disconnect: (hostId: string) => Promise<void>;
  // a project, chat, editor tab or terminal of the authority is open, so its connection is in use
  readonly hasOpenViews: (authorityKey: string) => boolean;
  // Settings at the Remote hosts section, on this host
  readonly openSettings: (hostId: string) => void;
  // generating, installing and verifying the passwordless key
  readonly keySetup: KeySetupDeps;
  readonly sshConfigFile?: string;
  // a fixed stage over the host's transport (the removal, ssh only; Make private), with ssh's prompts shown as the host's
  // attempt, each status line also to onLine as it arrives
  readonly runFixedStage: (hostId: string, script: string, onLine?: (line: string) => void) => Promise<{ readonly code: number | null; readonly lines: readonly string[] }>;
  // e2e only (DAMOCLES_E2E_REPAIR_STAGE): the status lines and exit Make private and start fresh reads in place of its stage
  readonly e2eRepairStage?: { readonly code: number | null; readonly lines: readonly string[] };
  // ssh -O exit on Damocles' master connection to the host, ending every session on it; nothing when it uses none
  readonly exitControlMaster: (hostId: string) => Promise<void>;
  // this computer's WSL distros, as wsl.exe lists them now
  readonly listDistros: () => Promise<WslListResult>;
  // wsl.exe --set-version <distro> 2, its output line by line
  readonly setWslVersion: ConversionDeps['setVersion'];
  // where a container's engine and the devcontainer CLI run: this computer, or the saved SSH host via
  readonly containerSide: (via: string | undefined) => ContainerSide;
  // a path's folder key where the devcontainer CLI runs: this computer's, or the connected SSH host via's
  readonly cliFolderKey: (via: string | undefined, path: string) => Promise<string>;
  // the engine a new container record uses (damocles.desktop.remote.containerEngine)
  readonly containerEngine: () => ContainerEngine;
  // this computer's folder picker; undefined on cancel
  readonly pickLocalFolder: () => Promise<string | undefined>;
  // a devcontainer record's trust gate, rejecting with the failure naming why nothing ran
  readonly containerGate: (hostId: string) => Promise<void>;
  // devcontainer up for the record, recording the container it gives; removeExisting: Rebuild
  readonly containerUp: (hostId: string, removeExisting: boolean, onLog: (log: ContainerRebuildRun['log']) => void) => Promise<void>;
  // the container's workspace folder as its project, selected
  readonly openContainerFolder: (hostId: string) => Promise<string>;
  readonly log: (line: string) => void;
}

// The daemon runs loginctl enable-linger for its own user (control.linger).
const LINGER_FEATURE = 'linger';
// The daemon appends Damocles' key to its user's authorized keys (control ssh.installAuthorizedKey).
const INSTALL_KEY_FEATURE = 'ssh.installAuthorizedKey';
// Its reply names the folder or file sshd's StrictModes refuses (InstallKeyResult.unsafePath).
const UNSAFE_PATH_FEATURE = 'ssh.installAuthorizedKey.unsafePath';
// The daemon removes a key line of Damocles' from its user's authorized keys (control ssh.removeAuthorizedKey).
const REMOVE_KEY_FEATURE = 'ssh.removeAuthorizedKey';
// the notice of a record whose ssh still signs in with the key every record shared, published from the record itself
const SHARED_KEY: PasswordlessNoticeCode = 'sharedKey';
// the host's notice once an attempt's target asked for its password despite Damocles' key (SshAttemptHooks.keyRefused)
const KEY_REFUSED: PasswordlessNoticeCode = 'keyRefused';
const KEY_REFUSED_NOTICE: HostNotice = { code: KEY_REFUSED, params: {} };
// a marked record's notice, published from the record (D20), and the one a removal of its old key lines raises
const OLD_KEY_TRUSTED = 'oldKeyTrusted';
const OLD_KEY_REMOVED = 'oldKeyRemoved';
// a connect that failed with these never signed in: the host was not reached, or its question was cancelled or its host key
// refused, so its old key goes on its next connect (the row's Later)
const NOT_SIGNED_IN: ReadonlySet<string> = new Set(['unresolved', 'refused', 'timedOut', 'unreachable', 'cancelled', 'hostKeyRefused']);
/** How long a connect waits on a marked record's old key removal before it goes on; the removal itself goes on. */
export const ATTACH_REVOKE_TIMEOUT_MS = 15_000;
// Lines of the old key removals' log a host keeps.
const MAX_OLD_KEY_LOG_LINES = 200;
// a POSIX account name a command may carry unquoted
const PLAIN_USER = /^[A-Za-z_][A-Za-z0-9._-]{0,63}$/;
// the failure Show log records for the step a passwordless setup threw in
const THREW_CODE: Record<PasswordlessStep, PasswordlessFailureCode> = { generate: 'keygenFailed', install: 'installFailed', verify: 'verifyFailed' };
// a daemon that lists held memory queues (the heldMemory mirror) and takes memory.deliverHeld and memory.discardHeld
export const HELD_MEMORY_FEATURE = 'user.memory.heldQueues';

// Kill refreshes the card once the daemon unlists the run, or after this many checks at most
const KILL_RUN_CHECKS = 30;
const KILL_RUN_CHECK_MS = 100;

// macOS privacy-protected folders under the home, whose EPERM names the folder (the sshd needs Full Disk Access).
const MAC_PRIVACY_FOLDERS = ['Desktop', 'Documents', 'Downloads', 'Library/Mobile Documents'];

// A daemon call that names a connection closed under it as HostNotConnectedError, any other failure as it is.
async function untilClosed<T>(connection: RemoteConnection, call: () => Promise<T>): Promise<T> {
  let closed = false;
  const subscription = connection.onClose(() => { closed = true; });
  try {
    return await call();
  } catch (err) {
    throw closed ? new HostNotConnectedError(err instanceof Error ? err.message : String(err)) : err;
  } finally {
    subscription.dispose();
  }
}

/** The privacy folder a failed listing on a macOS target lies in, or undefined. */
export function macPrivacyFolder(home: string, folder: string): string | undefined {
  const flavor = pathFor({ os: 'darwin' });
  return MAC_PRIVACY_FOLDERS.map((name) => flavor.join(home, name)).find((protectedFolder) => folder === protectedFolder || folder.startsWith(`${protectedFolder}/`));
}

// A remote core's options for its picker; title and buttonLabel are its own text, shown as text. extensions (without the dot,
// '*' for any) narrow a file picker's files.
export interface PickOptions {
  readonly title?: string;
  readonly defaultPath?: string;
  readonly buttonLabel?: string;
  readonly extensions?: readonly string[];
}

/** Whether a file picker with these extensions lists name; none or '*' lists every file. */
export function pickable(name: string, extensions: readonly string[] | undefined): boolean {
  if (extensions === undefined || extensions.includes('*')) return true;
  const dot = name.lastIndexOf('.');
  return dot > 0 && extensions.some((extension) => extension.toLowerCase() === name.slice(dot + 1).toLowerCase());
}

// A folder of a picker's roots: the root and the '/'-separated path under it ('' for the root itself).
interface Located {
  readonly project: Project;
  readonly relativePath: string;
}

// A located path as Files names it: its root joined with the relative path in the host's path flavour, any link on it kept.
function pathThrough(os: NodeJS.Platform, located: Located): string {
  return located.relativePath === '' ? located.project.fsPath : pathFor({ os }).join(located.project.fsPath, ...located.relativePath.split('/'));
}

// A host's run of one operation: the state its snapshot shows, and the call a second start joins while it runs.
interface OperationRun<S, T> {
  state: S;
  running: Promise<T> | undefined;
  // ends a run that can be cancelled as a whole (cancelRepair)
  controller?: AbortController;
}

// A notice main keeps for a host beyond its attempts: shown while raised; settledAt is attemptsStarted() when a user action
// last dropped it, so no attempt started by then raises it again.
interface HostNoticeState {
  readonly shown?: HostNotice;
  readonly settledAt: number;
  // an event's notice (oldKeyRemoved): noticeSequence when it was raised, so a dialog that opened after it can see it
  readonly raisedAt?: number;
}

// A Make private run as main keeps it; while it runs, the snapshot adds its prompt and the steps of its connect, which stay in it
// once it ended. connectAttempt: the connect the run started after the stage.
type RepairState = Omit<FolderRepairRun, 'prompt'> & { readonly connectAttempt?: string };

// What the runs of a host's repair did until now, for its Try again. refusal: the failure the latest stage answered; settled: the
// repair whose stage did its work, so only the connect is left.
interface CarriedRepair {
  readonly history: RepairHistory;
  readonly folder: string;
  readonly refusal: ConnectFailure | undefined;
  readonly settled?: FolderRepairMode;
  readonly versionsDeleted?: true;
  readonly installFolder?: string;
}

// Lines a host keeps of the first run of a repair, and of the runs after it.
const MAX_REPAIR_LOG_LINES = 200;

// A host's run in the key-replacement batch as main keeps it; its row adds the host's name and the prompt its ssh waits on.
type ReplacementState = Pick<KeyReplacementRow, 'step' | 'file' | 'reason' | 'failure'> & { readonly state: KeyReplacementState; readonly failed?: true };

// Why a removal kept an old key line.
type OldKeyFailure = Extract<OldKeyResult, { readonly ok: false }>;

// The open key-replacement batch: its hosts in order, and stopping once Cancel after this host was pressed.
interface KeyBatch {
  readonly id: string;
  readonly hostIds: readonly string[];
  phase: KeyReplacementBatch['phase'];
  stopping: boolean;
  stoppedAfter?: string;
}

// Safety's "Signs in with a key": ssh is given one. A marked record may have its own new key; one whose key file is gone is given none.
const signsInWithKey = (record: SshHostRecord | undefined): boolean => record?.identityFile !== undefined;

// The host may hold a key line Damocles installed, which Remove Damocles server offers to take out.
const namesKeyLine = (record: SshHostRecord | undefined): boolean => record?.installedKey !== undefined || record?.retiredKeys !== undefined || record?.sharedInstalledKey !== undefined;

// A key's SHA256 fingerprint as ssh-keygen prints it, from its type and blob.
const fingerprintOf = (entry: string): string => `SHA256:${createHash('sha256').update(Buffer.from(entry.split(' ')[1]!, 'base64')).digest('base64').replace(/=+$/, '')}`;

// An identity file and a key path name the same file: resolved, and without letter case on Windows.
function samePath(a: string, b: string): boolean {
  const [left, right] = [a, b].map((name) => path.resolve(name));
  return process.platform === 'win32' ? left!.toLowerCase() === right!.toLowerCase() : left === right;
}

// The Connect dialog openConnect shows: the host it shows now (the one it opened on, then the host of each start made in it), the
// attempt whose steps it hears (the one it opened on, then the one each start in it began or joined), the controller that
// withdraws this request alone, and the project a container's folder opened as while it showed that host.
interface OpenDialog {
  host: string | undefined;
  attemptId?: string;
  readonly withdraw: AbortController;
  opened?: string;
}

/** What openConnect opens the Connect dialog on, beside its host. */
export interface ConnectDialogOptions {
  readonly card?: 'rename' | 'show' | 'rebuild';
  readonly query?: string;
  readonly openFolder?: true;
  readonly anchor?: OverlayRect;
  readonly purpose?: 'signIn';
}

/** How a Connect dialog ended: shown false when it closed before it was on screen; opened, the project a container's folder opened as. */
export interface ConnectDialogEnd {
  readonly shown: boolean;
  readonly opened?: string;
}

// The picker open in the Connect dialog: the id its browse calls name, its authority, mode, roots and first folder.
interface OpenPick {
  readonly hostId: string;
  readonly authority: string;
  readonly mode: 'file' | 'folder';
  readonly roots: readonly Project[];
  readonly start: Located;
  readonly extensions: readonly string[] | undefined;
}

const shownLabel = (text: string | undefined): string | undefined => {
  if (text === undefined || text.trim() === '') return undefined;
  return text.length <= MAX_OVERLAY_LABEL_LENGTH ? text : `${text.slice(0, MAX_OVERLAY_LABEL_LENGTH - 1)}…`;
};

/** A known_hosts host spec the clipboard command may name: one word that ssh-keygen reads as a host, never an option. */
const isHostSpec = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._:[\]%-]{1,300}$/.test(value) && !value.startsWith('-');

/**
 * The saved hosts (SSH hosts, WSL distros, containers) as the Connect dialog, the host cards and the shell see them, and the Connect dialog's actions. Names,
 * colors and labels come only from this computer's host store; every id the overlay names is looked up here.
 */
export class RemoteHosts implements ConnectActions {
  private readonly deps: RemoteHostsDeps;
  // the hosts whose attempts the open dialog shows, which watch ends when that dialog closes
  private watching: Set<string> | undefined;
  // the picker the dialog shows, whose browse calls stay inside its roots
  private picking: OpenPick | undefined;
  // Locate's folder picker, which browses the whole host from its start folder; its authority may have no saved host (loopback)
  private pickingAnywhere: { readonly hostId: string; readonly authority: string; readonly start: string } | undefined;
  private dialog: OpenDialog | undefined;
  // per attempt, the opening of its container's folder in flight, which a second start of that attempt joins
  private readonly folderOpenings = new Map<string, Promise<string | undefined>>();
  // per host, the removal stage that refused with daemonRunning or terminalHostRunning, which Try again runs again with its run
  // key; keys: the key lines its script takes out
  private readonly pendingRemovals = new Map<string, { readonly script: string; readonly os: RemoveServerDeps['os']; readonly keys: readonly RemovedKey[]; readonly disableLinger: boolean }>();
  // per host, its latest passwordless setup and server removal, kept once ended until no Connect dialog or Settings shows
  private readonly setups = new Map<string, OperationRun<PasswordlessRun, PasswordlessResult>>();
  private readonly removals = new Map<string, OperationRun<Omit<ServerRemovalRun, 'prompt'>, RemoveServerResult>>();
  private readonly conversions = new Map<string, OperationRun<WslConversionRun, ConversionResult>>();
  private readonly rebuilds = new Map<string, OperationRun<ContainerRebuildRun, RebuildResult>>();
  private readonly repairs = new Map<string, OperationRun<RepairState, FolderRepairResult>>();
  // per host, what its repair did until now, kept whether or not a view shows it, until the host connects or is forgotten
  private readonly carriedRepairs = new Map<string, CarriedRepair>();
  // per host, the latest repair's lines, which its Show log document lists: its first run's, then each Try again's
  private readonly repairLogs = new Map<string, { readonly first: string[]; readonly later: string[] }>();
  // per host, the latest passwordless setup's account, which its Show log document tells
  private readonly setupReports = new Map<string, PasswordlessReport>();
  // each container record's state as its engine last reported it
  private readonly containerStates = new Map<string, ContainerState>();
  // per host and code, the notices main keeps beyond any attempt (docs/invariants.md "Remote daemon and wire", keyRefused)
  private readonly hostNotices = new Map<string, Map<HostNotice['code'], HostNoticeState>>();
  // per host, the removal of its old key lines in flight, which an attach, Try again and the batch share
  private readonly revokes = new Map<string, Promise<OldKeyResult>>();
  // per host whose connect waits on that removal, what ends the wait and lets the connect finish
  private readonly attachWaits = new Map<string, () => void>();
  // per host, why its last removal kept an old line, which the oldKeyTrusted notice shows until one succeeds
  private readonly oldKeyFailures = new Map<string, OldKeyFailure>();
  // per host, the removals' lines, which its Show log document lists
  private readonly oldKeyLogs = new Map<string, string[]>();
  // per host, its run in the key-replacement batch
  private readonly replacements = new Map<string, OperationRun<ReplacementState, ReplacementState>>();
  // hosts whose connect the batch started, whose attach leaves their old lines to the batch's last step
  private readonly batchConnects = new Set<string>();
  // key paths, and Damocles' home, whose stat failed otherwise than missing: logged once per launch
  private readonly unreadableKeyPaths = new Set<string>();
  private batch: KeyBatch | undefined;
  // counts the event notices raised (HostNoticeState.raisedAt)
  private noticeSequence = 0;
  // the last HostOperations revision built
  private revision = 0;
  // the distros as wsl.exe listed them last; empty before the first list and after a failed one, which is logged
  private distros: readonly WslDistroInfo[] = [];

  constructor(deps: RemoteHostsDeps) {
    this.deps = deps;
  }

  /** Every saved host for ShellState. */
  shellHosts(): ShellHost[] {
    return this.deps.store.hosts().map((record) => this.shellHostOf(record));
  }

  /** One saved host as ShellState lists it; undefined for a host the store does not hold. */
  shellHost(hostId: string): ShellHost | undefined {
    const record = this.deps.store.host(hostId);
    return record === undefined ? undefined : this.shellHostOf(record);
  }

  private shellHostOf(record: HostRecord): ShellHost {
    const os = hostOs(record);
    const skew = this.skew(record.id);
    return {
      hostId: record.id,
      kind: record.kind,
      ...(record.kind === 'container' ? { container: { origin: record.origin, ...(record.image !== undefined ? { image: record.image } : {}), ...(record.via !== undefined ? { via: record.via } : {}) } } : {}),
      authorityKey: this.authorityOf(record.id),
      name: record.name,
      ...(record.color !== undefined ? { color: record.color } : {}),
      ...(os !== undefined ? { os } : {}),
      connection: this.connectionOf(record.id),
      signInNeeded: this.deps.connections.signInNeeded(record.id),
      ...this.removed(record.id),
      ...(skew !== undefined ? { clockSkewMs: skew } : {}),
      ...this.quality(record.id),
      ...this.update(record.id),
      ...(this.deps.canCheckForUpdates() ? { canCheckForUpdates: true as const } : {}),
      ...(record.kind === 'ssh' && record.revokePending ? { revokePending: true as const } : {}),
    };
  }

  /** Every saved host as its card shows it, most recently used first. */
  cards(): HostCardInfo[] {
    return [...this.deps.store.hosts()].sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0)).map((record) => this.card(record));
  }

  /** The distros of the last list, each with its host record's id once it has one. */
  distroInfos(): WslDistroInfo[] {
    return this.distros.map((distro) => {
      const hostId = this.deps.store.wslHost(distro.distro)?.id;
      return { distro: distro.distro, state: distro.state, version: distro.version, isDefault: distro.isDefault, ...(hostId !== undefined ? { hostId } : {}) };
    });
  }

  /** Lists the distros again; a failed list is logged and leaves none. Resolves the new list. */
  async refreshDistros(): Promise<readonly WslDistroInfo[]> {
    await this.relist();
    return this.distroInfos();
  }

  /** Lists the distros again and says whether wsl.exe lists distro now, or could not list at all. */
  async distroListing(distro: string): Promise<DistroListing> {
    if (!(await this.relist())) return 'listFailed';
    return this.distros.some((listed) => listed.distro === distro) ? 'listed' : 'notListed';
  }

  // whether wsl.exe answered the list
  private async relist(): Promise<boolean> {
    const listed = await this.deps.listDistros();
    if (!listed.ok && listed.reason !== 'notWindows') this.deps.log(`[remote] listing the WSL distros failed: ${listed.reason}`);
    this.distros = listed.ok ? listed.distros : [];
    return listed.ok;
  }

  /** Whether the authority's target shares this computer's loopback: a distro the last list shows on WSL 1, whose network is Windows' own. */
  sharesClientLoopback(authorityKey: string): boolean {
    const hostId = this.deps.store.hostIdOf(authorityKey);
    const record = hostId === undefined ? undefined : this.deps.store.host(hostId);
    return record?.kind === 'wsl' && this.distros.some((distro) => distro.distro === record.distro && distro.version === 1);
  }

  // the host's authority key; a host the store does not hold has none
  private authorityOf(hostId: string): string {
    const authority = this.deps.store.authorityOf(hostId);
    if (authority === undefined) throw new Error(`No saved host ${hostId}`);
    return authority;
  }

  // the one list the dialog shows and start({alias}) accepts, within the dialog's bound
  private async configAliases(): Promise<readonly string[]> {
    const aliases = await this.deps.sshConfigAliases();
    if (aliases.length > MAX_SSH_CONFIG_ALIASES) this.deps.log(`[remote] the ssh config names ${aliases.length} hosts; the Connect dialog lists the first ${MAX_SSH_CONFIG_ALIASES}`);
    return aliases.slice(0, MAX_SSH_CONFIG_ALIASES);
  }

  connectionOf(hostId: string): ProjectConnection {
    const authority = this.authorityOf(hostId);
    if (this.unattached(authority)) return 'offline';
    return hostConnection(this.deps.state(authority), this.deps.connections.failure(hostId));
  }

  /** Why the host's latest attempt failed, while its card shows it as failed: none for a cancelled attempt or a disconnected host. */
  standingFailure(hostId: string): ConnectFailure | undefined {
    return this.connectionOf(hostId) === 'failed' ? this.deps.connections.failure(hostId) : undefined;
  }

  // a daemon of another protocol serves this app no workspace, which is no failure of the connection
  private unattached(authorityKey: string): boolean {
    return this.deps.update(authorityKey)?.source === 'otherProtocol';
  }

  /**
   * Opens the Connect dialog on the host list, or with hostId straight to that host: an attempt in flight shows with its
   * waiting prompt, an attempt that met a changed host key shows that failure, and otherwise the dialog starts one itself for
   * a host that is not connected. card opens the host's card instead, starting nothing and showing a running attempt only in
   * its status, never its timeline; 'rename' with its name field open,
   * 'rebuild' at a devcontainer's Rebuild Container confirmation. query fills the host list's search, as if typed, starting nothing.
   * The dialog shows the distros and container states last listed; their fresh lists follow once it is on screen. openFolder
   * (Reopen in Container): a connected devcontainer shows its connected attempt while its folder opens, where its folder browser
   * would show otherwise. anchor (with card 'show'): the chip the card hangs from as a popover. purpose 'signIn' (a "Sign in to <host>" banner): the dialog closes once the
   * host connects, and a host already connected opens nothing. Settles once the dialog closed.
   */
  async openConnect(hostId?: string, options: ConnectDialogOptions = {}): Promise<ConnectDialogEnd> {
    const { card, query, openFolder, anchor, purpose } = options;
    const overlay = this.deps.overlay();
    if (!overlay) throw new Error('No window shows the Connect dialog');
    const record = hostId === undefined ? undefined : this.deps.store.host(hostId);
    if (hostId !== undefined && !record) throw new Error(`No saved host ${hostId}`);
    if (purpose === 'signIn' && hostId !== undefined && this.connectionOf(hostId) === 'connected') return { shown: false };
    // this dialog replaces an open picker, whose confinement goes with it
    this.picking = undefined;
    this.pickingAnywhere = undefined;
    const known = new Set(this.deps.store.hosts().flatMap((saved) => (saved.kind === 'ssh' && saved.destination.kind === 'alias' ? [saved.destination.alias] : [])));
    const aliases = (await this.configAliases()).filter((alias) => !known.has(alias));
    const joined = openFolder && hostId !== undefined && this.connectionOf(hostId) === 'connected' ? this.deps.connections.connect(hostId, true, { user: true }) : undefined;
    const attempt = hostId === undefined ? undefined : this.deps.connections.attempt(hostId);
    // the timeline's Escape cancels its attempt, which stops a reconnect loop; a card, anchored or not, never shows it, nor its question
    const running = card === undefined && attempt && attempt.step !== 'connected' && attempt.step !== 'failed' ? attempt : undefined;
    // a changed host key stops every attempt: the dialog shows that failure and starts none until the user retries
    const keyChanged = card === undefined && attempt?.step === 'failed' && attempt.failure?.code === 'hostKeyChanged' ? attempt : undefined;
    // the one attempt whose steps the dialog hears until a start in it binds another; with none it hears no step
    const shown = running ?? keyChanged ?? (joined !== undefined && attempt?.attemptId === joined ? attempt : undefined);
    const request = parseConnectRequest({
      kind: 'connect',
      ...(hostId !== undefined ? { hostId } : {}),
      ...(card !== undefined ? { card } : {}),
      ...(anchor !== undefined ? { anchor } : {}),
      ...(query !== undefined ? { query } : {}),
      ...(purpose !== undefined ? { purpose } : {}),
      hosts: this.cards(),
      distros: this.distroInfos(),
      sshConfigAliases: aliases,
      ...(shown ? { attempt: shown } : {}),
    });
    if (!request) throw new Error('The Connect dialog exceeds the overlay bounds');
    const watching = new Set<string>();
    this.watching = watching;
    const openedAt = this.noticeSequence;
    const dialog: OpenDialog = { host: hostId, ...(shown ? { attemptId: shown.attemptId } : {}), withdraw: new AbortController() };
    this.dialog = dialog;
    // the dialog waits on a devcontainer's timeline for its folder to open
    if (running && hostId !== undefined && record?.kind === 'container' && record.origin === 'devcontainer') void this.openWhenConnected(hostId, running.attemptId);
    if (joined !== undefined && hostId !== undefined) {
      watching.add(hostId);
      void this.openWhenConnected(hostId, joined);
    }
    let onScreen = false;
    let screened!: (onScreen: boolean) => void;
    const shownOrClosed = new Promise<boolean>((resolve) => (screened = resolve));
    const answered = overlay.request(request, () => {
      onScreen = true;
      screened(true);
      if (hostId === undefined || !shown) return;
      // the sign-in banner stays until the user can see the prompt it stands for
      if (running) {
        this.deps.connections.watch(hostId, true);
        watching.add(hostId);
      }
      // a dialog that waited behind a question or a page load would show its attempt as it stood when asked
      this.sendStep(overlay, dialog, hostId);
    }, dialog.withdraw.signal);
    this.refreshLists(dialog, shownOrClosed);
    try {
      await answered;
    } finally {
      screened(false);
      // a dialog opened meanwhile replaced this one and keeps watching what it shows
      for (const watched of watching) if (!this.watching?.has(watched) || this.watching === watching) this.deps.connections.watch(watched, false);
      if (this.watching === watching) this.watching = undefined;
      if (this.dialog === dialog) this.dialog = undefined;
      this.dropUnshownRuns();
      // a removed line raised before this dialog opened could be seen on its card, so it goes as the card does
      for (const [hostId, notices] of [...this.hostNotices]) if ((notices.get(OLD_KEY_REMOVED)?.raisedAt ?? Infinity) <= openedAt) this.dropHostNotice(hostId, OLD_KEY_REMOVED, false);
    }
    return { shown: onScreen, ...(dialog.opened !== undefined ? { opened: dialog.opened } : {}) };
  }

  // The distros and container states listed again behind the dialog, pushed only once it is on screen, since a push made
  // before the overlay page holds the request is dropped.
  private refreshLists(dialog: OpenDialog, shown: Promise<boolean>): void {
    void Promise.all([this.refreshDistros(), this.refreshContainers()]).then(async () => {
      if (!(await shown) || this.dialog !== dialog) return;
      const overlay = this.deps.overlay();
      if (overlay?.isOpen('connect')) this.sendCards(overlay);
    }).catch((err: unknown) => this.deps.log(`[remote] listing the distros and containers for the Connect dialog failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  /**
   * Reopen in Container: the Connect dialog on the devcontainer record, whose own start connects it and opens its folder.
   * Settles once the dialog closed: the project the folder opened as; cancelled when it closed first, before it was on screen
   * among them; else the failure of the host's attempt.
   */
  async reopenInContainer(hostId: string): Promise<ReopenInContainerResult> {
    this.devcontainerRecord(hostId);
    const ended = await this.openConnect(hostId, { openFolder: true });
    if (ended.opened !== undefined) return { ok: true, projectKey: ended.opened };
    const failure = this.deps.connections.failure(hostId);
    return !ended.shown || failure === undefined || failure.code === 'cancelled' ? { ok: false, code: 'cancelled' } : { ok: false, code: 'connectFailed', message: failure.code };
  }

  /** A host's attempt or state changed: the open dialog hears the step only of the attempt it is bound to, then its host list. */
  hostChanged(hostId: string): void {
    // the removal and repair stages' ssh asks its questions as the host's attempt, and a repair shows its connect's steps
    if (this.removals.get(hostId)?.running || this.repairs.get(hostId)?.running) this.operationsChanged(hostId);
    // a connected host's folder is private and serves, so nothing of its repair is left to try again; a running one ends first
    else if (this.carriedRepairs.has(hostId) && this.deps.connections.attempt(hostId)?.step === 'connected') this.carriedRepairs.delete(hostId);
    // a batch row shows the question its host's connect waits on
    if (this.batch?.hostIds.includes(hostId)) this.batchChanged();
    const overlay = this.deps.overlay();
    if (!overlay?.isOpen('connect')) return;
    if (this.dialog) this.sendStep(overlay, this.dialog, hostId);
    this.sendCards(overlay);
  }

  // A step reaches only the dialog bound to its attempt, so another attempt's question never opens over a card or the host list.
  private sendStep(overlay: NonNullable<ReturnType<RemoteHostsDeps['overlay']>>, dialog: OpenDialog, hostId: string): void {
    const attempt = this.deps.connections.attempt(hostId);
    if (!attempt || attempt.attemptId !== dialog.attemptId) return;
    const step = parseConnectStep(attempt);
    if (step) overlay.send(OVERLAY_CHANNELS.connectStep, step);
    else this.deps.log(`[remote] ${hostId}: the attempt's step exceeds the overlay bounds; the Connect dialog keeps the last one`);
  }

  /** The host list changed (a rename, a setting, a project added or removed): the open dialog and Settings hear it. */
  hostsChanged(): void {
    const overlay = this.deps.overlay();
    if (overlay?.isOpen('connect')) this.sendCards(overlay);
    if (!overlay?.isOpen('connect') && !overlay?.isOpen('settings')) return;
    const entries = parseHostEntries(this.entries());
    if (entries) overlay.send(OVERLAY_CHANNELS.hostsEntries, entries);
    else this.deps.log('[remote] the saved hosts exceed the overlay bounds; the overlay keeps the last list');
  }

  // Rebuilt by the parser the dialog's request passes, so a push never carries what the request could not.
  private sendCards(overlay: NonNullable<ReturnType<RemoteHostsDeps['overlay']>>): void {
    const cards = parseConnectHosts(this.cards());
    if (cards) overlay.send(OVERLAY_CHANNELS.connectHosts, cards);
    else this.deps.log('[remote] the host list exceeds the overlay bounds; the Connect dialog keeps the last one');
    const distros = parseConnectDistros(this.distroInfos());
    if (distros) overlay.send(OVERLAY_CHANNELS.connectDistros, distros);
    else this.deps.log('[remote] the distro list exceeds the overlay bounds; the Connect dialog keeps the last one');
  }

  /** Every saved host as Settings > Remote hosts lists it, in saved order. */
  entries(): RemoteHostEntry[] {
    return this.deps.store.hosts().map((record) => {
      const os = hostOs(record);
      const { settings } = record;
      const ssh = record.kind === 'ssh' ? record : undefined;
      return {
        hostId: record.id,
        kind: record.kind,
        ...(record.kind === 'container' ? { container: this.containerInfo(record) } : {}),
        authorityKey: this.authorityOf(record.id),
        name: record.name,
        destinationLabel: labelOf(record),
        ...(os !== undefined ? { os } : {}),
        ...(ssh?.platform !== undefined ? { detectedOs: ssh.platform.os } : {}),
        connection: this.connectionOf(record.id),
        settings: {
          ...(record.color !== undefined ? { color: record.color } : {}),
          ...(settings.defaultPermissionMode !== undefined ? { defaultPermissionMode: settings.defaultPermissionMode } : {}),
          allowBypass: settings.allowBypass === true,
          forwardAgent: settings.forwardAgent === true,
          rememberPassword: settings.rememberPassword === true,
          browserLocalNetwork: settings.browserLocalNetwork === true,
          openLinksWithoutAsking: settings.openLinksWithoutAsking === true,
          ...(ssh?.osOverride !== undefined ? { osOverride: ssh.osOverride } : {}),
          ...(settings.installFolder !== undefined ? { installFolder: settings.installFolder } : {}),
        },
        facts: {
          passwordless: signsInWithKey(ssh),
          keyInstalledByDamocles: namesKeyLine(ssh),
          lingerEnabledByDamocles: ssh?.lingerEnabledByDamocles === true,
          alwaysCredentialHosts: record.alwaysCredentialHosts ?? [],
          alwaysForgeAccounts: record.alwaysForgeAccounts ?? [],
        },
        heldMemoryQueues: this.heldQueuesOf(record.id),
      };
    });
  }

  private heldQueuesOf(hostId: string): readonly HeldMemoryQueue[] {
    if (this.connectionOf(hostId) !== 'connected') return [];
    const queues = this.deps.heldMemory(this.authorityOf(hostId))?.queues() ?? [];
    if (queues.length <= MAX_HELD_MEMORY_QUEUES) return queues;
    this.deps.log(`[remote] ${hostId}: ${queues.length - MAX_HELD_MEMORY_QUEUES} held memory queues past the ${MAX_HELD_MEMORY_QUEUES} the overlay shows are left out`);
    return queues.slice(0, MAX_HELD_MEMORY_QUEUES);
  }

  /** Deliver here: the held queue goes to this computer's device on the host, which then drains it. */
  async deliverHeldMemory(hostId: string, queueId: string): Promise<HeldMemoryResult> {
    return this.heldMemoryAction(hostId, queueId, (held) => held.deliver(queueId));
  }

  /** Discard: the held queue is deleted; the overlay confirmed it. */
  async discardHeldMemory(hostId: string, queueId: string): Promise<HeldMemoryResult> {
    return this.heldMemoryAction(hostId, queueId, (held) => held.discard(queueId));
  }

  private async heldMemoryAction(hostId: string, queueId: string, act: (held: HeldMemoryHost) => Promise<boolean>): Promise<HeldMemoryResult> {
    this.record(hostId);
    const held = this.connectionOf(hostId) === 'connected' ? this.deps.heldMemory(this.authorityOf(hostId)) : undefined;
    if (!held) return { ok: false, code: 'notConnected' };
    let done: boolean;
    try {
      done = await act(held);
    } catch (err) {
      this.deps.log(`[remote] ${hostId}: held memory queue ${queueId} failed: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    }
    this.deps.log(`[remote] ${hostId}: held memory queue ${queueId} ${done ? 'taken' : 'was no longer held'}`);
    return done ? { ok: true } : { ok: false, code: 'gone' };
  }

  /**
   * One setting of a host. A color reaches every badge, stripe and chat page at once; the default mode, YOLO and agent
   * forwarding reach the host's attached core as its clientPolicy; forwarding also takes a new ssh session; Remember password
   * turned off deletes the answers it kept.
   */
  async setSetting(hostId: string, change: HostSettingChange): Promise<void> {
    const before = this.record(hostId);
    await this.deps.store.setHostSetting(hostId, change);
    const after = this.record(hostId);
    if (change.key === 'color') this.deps.renamed(hostId, before.name);
    if (change.key === 'defaultPermissionMode' || change.key === 'allowBypass' || change.key === 'forwardAgent' || change.key === 'osOverride') this.deps.policyChanged(hostId);
    if (change.key === 'rememberPassword' && !change.value) await this.deps.deleteRememberedSecrets(hostId);
    // forwarding is the ssh master's option; a container's relay follows its clientPolicy on the connection it has
    if (before.kind === 'ssh' && forwardsAgent(before) !== forwardsAgent(after) && this.deps.connection(this.authorityOf(hostId))) await this.deps.reconnectFresh(hostId);
  }

  /** Revoke: the pair (this host, credentialHost) asks again on its next credential request. */
  async revokeCredentialHost(hostId: string, credentialHost: string): Promise<void> {
    this.record(hostId);
    await this.deps.store.revokeCredentialHost(hostId, credentialHost);
  }

  /** Revoke: this host's git asks again before it uses the account. */
  async revokeForgeAccount(hostId: string, accountId: string): Promise<void> {
    this.record(hostId);
    await this.deps.store.revokeForgeAccount(hostId, accountId);
  }

  /** Set up passwordless login: generate, install, verify. A call while the host's setup runs joins it. */
  async setUpPasswordless(hostId: string): Promise<PasswordlessResult> {
    const record = this.record(hostId);
    if (record.kind !== 'ssh') return { ok: false, step: 'install', code: 'unsupported', params: {} };
    const pending: PasswordlessStepState = 'pending';
    const notice = this.ownNotices(record).find((shown): shown is HostNotice & { readonly code: PasswordlessNoticeCode } => shown.code === KEY_REFUSED || shown.code === SHARED_KEY)?.code;
    const unrecordedShared = this.setups.get(hostId)?.running ? undefined : await this.unrecordedShared(record);
    // the shared key's line and an own key's earlier one differ from any new key, so they show the fourth step from the start
    const removeKey: PasswordlessOldKey | undefined = record.sharedInstalledKey !== undefined || unrecordedShared !== undefined ? 'shared' : record.retiredKeys !== undefined ? 'own' : undefined;
    const result = await this.operate(
      this.setups,
      hostId,
      { steps: { generate: pending, install: pending, verify: pending }, ...(notice !== undefined ? { notice } : {}), ...(removeKey !== undefined ? { remove: { key: removeKey, state: pending } } : {}) },
      (update, run) => this.runPasswordless(hostId, record, (step, state) => update({ ...run.state, steps: { ...run.state.steps, [step]: state } }), (remove) => {
        const { remove: before, ...rest } = run.state;
        if (remove !== undefined || before !== undefined) update(remove === undefined ? rest : { ...rest, remove });
      }, run, unrecordedShared),
      (state, result) => ({ ...state, steps: result.ok ? state.steps : { ...state.steps, [result.step]: 'failed' }, result }),
    );
    // after the run's result reached the overlay, so the notice holding the run never leaves it unfinished
    if (result.ok) {
      this.dropHostNotice(hostId, KEY_REFUSED, true);
      this.dropHostNotice(hostId, OLD_KEY_REMOVED, false);
    }
    if (notice === SHARED_KEY) this.hostChanged(hostId);
    return result;
  }

  /** An attempt's verdict on Damocles' key (RemoteConnectionsDeps.keyRefused): a refusal raises keyRefused, a sign-in without it drops it. */
  keyRefused(hostId: string, refused: boolean, attempt: number): void {
    if (!refused) {
      this.dropHostNotice(hostId, KEY_REFUSED, false);
      return;
    }
    if (!this.raiseHostNotice(hostId, KEY_REFUSED_NOTICE, attempt)) return;
    // the notice offers its setup afresh, which a run that ended before it would replace
    const setup = this.setups.get(hostId);
    if (setup && !setup.running) {
      this.setups.delete(hostId);
      this.operationsChanged(hostId);
    }
  }

  // Shows a host-level notice on the host's card: false when it already shows, the host is gone, or a user action dropped it
  // after the attempt started.
  private raiseHostNotice(hostId: string, notice: HostNotice, attempt: number): boolean {
    if (!this.deps.store.host(hostId)) return false;
    const notices = this.hostNotices.get(hostId) ?? new Map<HostNotice['code'], HostNoticeState>();
    const state = notices.get(notice.code);
    const settledAt = state?.settledAt ?? 0;
    if (state?.shown !== undefined || attempt <= settledAt) return false;
    notices.set(notice.code, { shown: notice, settledAt });
    this.hostNotices.set(hostId, notices);
    this.hostChanged(hostId);
    return true;
  }

  // Drops a host-level notice; settled: a user action removed its cause, so no attempt started by now raises it again.
  private dropHostNotice(hostId: string, code: HostNotice['code'], settled: boolean): void {
    const notices = this.hostNotices.get(hostId) ?? new Map<HostNotice['code'], HostNoticeState>();
    const state = notices.get(code);
    if (!settled && state?.shown === undefined) return;
    notices.set(code, { settledAt: settled ? this.deps.connections.attemptsStarted() : state!.settledAt });
    this.hostNotices.set(hostId, notices);
    if (state?.shown !== undefined) this.hostChanged(hostId);
  }

  // The host's notices beyond its attempts: those main raised, and those its record implies. sharedKey shows while ssh signs in
  // with the shared key, and while the run it started is running, since that run moves the record off it before it ends; it
  // gives way to keyRefused, whose setup does the same.
  // A marked record's oldKeyTrusted leads, with the cause of its last failed removal, and stands in for an older oldKeyRemoved.
  private ownNotices(record: HostRecord): HostNotice[] {
    const marked = record.kind === 'ssh' && record.revokePending === true;
    const raised = [...(this.hostNotices.get(record.id)?.values() ?? [])].flatMap((state) => (state.shown && !(marked && state.shown.code === OLD_KEY_REMOVED) ? [state.shown] : []));
    const setup = this.setups.get(record.id);
    const moving = setup?.running !== undefined && setup.state.notice === SHARED_KEY;
    const shared = !raised.some((notice) => notice.code === KEY_REFUSED) && (moving || this.onSharedKey(record));
    const own = shared ? [...raised, { code: SHARED_KEY, params: {} }] : raised;
    if (!marked) return own;
    const failure = this.oldKeyFailures.get(record.id);
    return [{ code: OLD_KEY_TRUSTED, params: failure ? { failure: failure.code, ...failure.params } : {} }, ...own];
  }

  // The shared key's line, while the record signs in with the shared key yet holds no slot for it (its install answered
  // present): only when the public key is Damocles' and is the one its private key gives, else undefined.
  private async unrecordedShared(record: HostRecord): Promise<Omit<InstalledKey, 'file'> | undefined> {
    if (record.kind !== 'ssh' || record.sharedInstalledKey !== undefined || !this.onSharedKey(record)) return undefined;
    const file = sharedKeyFile(this.deps.keySetup.folder);
    const unnamed = (why: string): undefined => {
      this.deps.log(`[remote] ${record.id}: the shared key's line cannot be named, so it stays on the host: ${why}`);
      return undefined;
    };
    let text: string;
    try {
      text = await fs.readFile(`${file}.pub`, 'utf8');
    } catch (err) {
      return unnamed(err instanceof Error ? err.message : String(err));
    }
    const [type, blob, comment] = text.trim().split(/\s+/);
    const entry = `${type} ${blob}`;
    if (!KEY_ENTRY.test(entry) || comment?.startsWith('damocles@') !== true) return unnamed(`${file}.pub is not a Damocles key line`);
    const keygen = await this.deps.keySetup.resolveKeygen().catch(() => undefined);
    if (keygen === undefined) return unnamed('no ssh-keygen on this computer');
    try {
      if ((await derivedPublicKey(this.deps.keySetup, keygen, file)) !== entry) return unnamed(`${file}.pub is not the public half of ${file}`);
    } catch (err) {
      return unnamed(err instanceof Error ? err.message : String(err));
    }
    return { fingerprint: fingerprintOf(entry), entry };
  }

  // Names the own key ssh is given while the record names no line of it, as an app before per-host keys leaves the record: a setup
  // then keeps the key, Remove Damocles server offers it and a key file that goes marks it. The line has no file, since nothing
  // says which one holds it. Throws while the key file cannot be judged.
  private async nameOwnKey(record: SshHostRecord): Promise<SshHostRecord> {
    const ownFile = hostKeyFile(this.deps.keySetup.folder, record.id);
    if (record.installedKey !== undefined || record.identityFile === undefined || !samePath(record.identityFile, ownFile)) return record;
    const entry = await ownKeyEntry(this.deps.keySetup, ownFile);
    if (entry === undefined || record.retiredKeys?.some((line) => line.entry === entry)) return record;
    this.deps.log(`[remote] ${record.id}: named the line of the key ssh is given, which its record did not name`);
    await this.deps.store.recordInstalledKey(record.id, { fingerprint: fingerprintOf(entry), entry });
    return this.sshRecord(record.id);
  }

  private onSharedKey(record: HostRecord): boolean {
    return record.kind === 'ssh' && record.identityFile !== undefined && isSharedKeyFile(this.deps.keySetup.folder, record.identityFile);
  }

  // The record signs in with the shared key or names its line.
  private usesSharedKey(record: HostRecord): boolean {
    return this.onSharedKey(record) || (record.kind === 'ssh' && record.sharedInstalledKey !== undefined);
  }

  // D13: the shared key pair goes once no record's ssh signs in with it; never while the host store could not read its records. Only
  // for a record that used the shared key (usesSharedKey) before the change, since the key folder is the user's and another
  // profile's records may sign in with it.
  private async pruneSharedKey(): Promise<void> {
    const unreadable = this.deps.store.unreadable();
    if (unreadable !== undefined || this.deps.store.hosts().some((record) => this.onSharedKey(record))) return;
    try {
      await deleteSharedKey(this.deps.keySetup.folder, this.deps.log);
    } catch (err) {
      this.deps.log(`[remote] the shared key could not be deleted: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Damocles' home on this computer, the key folder's parent.
  private damoclesHome(): string {
    return path.resolve(path.dirname(this.deps.keySetup.folder));
  }

  // One stat per key path for a check: false only for a file known to be gone. Undefined while Damocles' home cannot be read
  // (a repair moving it, an unmounted home), when no key is judged missing.
  private async keyPresence(): Promise<((file: string) => Promise<boolean>) | undefined> {
    const unreadable = (file: string, err: NodeJS.ErrnoException, what: string): void => {
      if (this.unreadableKeyPaths.has(file)) return;
      this.unreadableKeyPaths.add(file);
      this.deps.log(`[remote] ${what} ${file} cannot be read (logged once): ${err.message}`);
    };
    const home = this.damoclesHome();
    try {
      await fs.stat(home);
    } catch (err) {
      unreadable(home, err as NodeJS.ErrnoException, 'Damocles\' home, so no key file is judged missing while');
      return undefined;
    }
    const stats = new Map<string, Promise<boolean>>();
    return (file) => {
      const resolved = path.resolve(file);
      let found = stats.get(resolved);
      if (!found) {
        // a stat that fails otherwise counts as present: only a file known to be gone marks a record
        found = fs.stat(resolved).then(() => true, (err: NodeJS.ErrnoException) => {
          if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return false;
          unreadable(resolved, err, 'the key file');
          return true;
        });
        stats.set(resolved, found);
      }
      return found;
    };
  }

  /**
   * The check at launch. A crash between a setup's recorded new key and its shared line's removal left that line in its slot and
   * the shared pair here, so the pair goes first and the check marks the line for the next connect. Only while a record names a
   * shared line: the key folder is the user's, and the records of another profile may sign in with the shared key.
   */
  async checkKeyFilesAtLaunch(): Promise<void> {
    if (this.deps.store.hosts().some((record) => record.kind === 'ssh' && record.sharedInstalledKey !== undefined)) await this.pruneSharedKey();
    await this.checkKeyFiles();
  }

  /**
   * Names the own key ssh is given where the record names none, retires the own key of each SSH record whose key file is gone,
   * marks each record holding the line of a key given up (D20), and drops an identity file of Damocles' that is missing, so ssh
   * is no longer given it; one stat per key path. A key file that comes back clears nothing. Main runs it at launch, after a
   * local repair, before each connect and when the window gains focus.
   */
  async checkKeyFiles(hostIds?: readonly string[]): Promise<void> {
    if (this.deps.store.unreadable() !== undefined) return;
    const present = await this.keyPresence();
    if (!present) return;
    for (const record of this.deps.store.hosts()) {
      if (record.kind !== 'ssh' || (hostIds !== undefined && !hostIds.includes(record.id))) continue;
      // a setup or replacement under way holds a replaced line for a moment and removes it itself, so nothing is marked meanwhile;
      // only the shared key's loss is noted, since its file may be back by the next check
      const busy = this.setups.get(record.id)?.running || this.replacements.get(record.id)?.running || this.revokes.has(record.id);
      try {
        if (!busy) await this.checkKeyFile(record, present);
        else if (await this.sharedGone(record, present)) await this.deps.store.recordKeyCheck(record.id, { orphaned: false, sharedGone: true });
      } catch (err) {
        this.deps.log(`[remote] ${record.id}: checking its key files failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Whether the record's shared line is to be given up now: the shared key's file is gone, or no record signs in with it; one that
  // does may be on this account.
  private async sharedGone(record: SshHostRecord, present: (file: string) => Promise<boolean>): Promise<boolean> {
    if (record.sharedInstalledKey?.givenUp === true || !oldLinesOf(record, record.installedKey?.entry).some((old) => old.key === 'shared')) return false;
    return !(this.deps.store.hosts().some((host) => this.onSharedKey(host)) && (await present(sharedKeyFile(this.deps.keySetup.folder))));
  }

  private async checkKeyFile(held: SshHostRecord, present: (file: string) => Promise<boolean>): Promise<void> {
    const record = await this.nameOwnKey(held).catch((err: unknown) => {
      this.deps.log(`[remote] ${held.id}: the key ssh is given could not be named: ${err instanceof Error ? err.message : String(err)}`);
      return held;
    });
    const folder = this.deps.keySetup.folder;
    const ownFile = hostKeyFile(folder, record.id);
    const goneKey = record.installedKey !== undefined && !(await present(ownFile)) ? record.installedKey : undefined;
    const sharedGone = await this.sharedGone(record, present);
    const orphaned = goneKey !== undefined || sharedGone || this.revocable(record).length > 0;
    const identity = record.identityFile;
    const ours = identity !== undefined && (isSharedKeyFile(folder, identity) || samePath(identity, ownFile));
    const dropIdentityFile = ours && !(await present(identity)) ? identity : undefined;
    if (goneKey === undefined && !sharedGone && !(orphaned && record.revokePending !== true) && dropIdentityFile === undefined) return;
    if (!this.deps.store.sshHost(record.id)) return;
    this.deps.log(`[remote] ${record.id}: ${orphaned ? 'marked, since the host still trusts a key this computer gave up' : 'its key file is gone'}${goneKey !== undefined ? `; its own key ${goneKey.fingerprint} waits for removal` : ''}${dropIdentityFile !== undefined ? `; ssh is no longer given ${dropIdentityFile}` : ''}`);
    await this.deps.store.recordKeyCheck(record.id, { orphaned, sharedGone, ...(goneKey !== undefined ? { goneKey } : {}), ...(dropIdentityFile !== undefined ? { dropIdentityFile } : {}) });
    // the notice names a key ssh is no longer given
    if (dropIdentityFile !== undefined) this.dropHostNotice(record.id, KEY_REFUSED, true);
    this.hostChanged(record.id);
  }

  /**
   * The host's daemon attached: a marked record's old key lines go before anything else this connect does (D20), waited on
   * for ATTACH_REVOKE_TIMEOUT_MS at most, and no longer than until the user's Cancel (cancel) or cancelled. A connect the
   * key-replacement batch started leaves them to its last step.
   */
  async attached(hostId: string, cancelled?: AbortSignal): Promise<void> {
    if (!this.batchConnects.has(hostId) && this.deps.store.sshHost(hostId)?.revokePending === true) await this.revokeWithinBound(hostId, cancelled);
    // the cancel ended the attached host's transport, so it leaves as Disconnect Host does and nothing reconnects it; not
    // awaited, since the disconnect waits for this attempt to end
    if (cancelled?.aborted) void this.deps.disconnect(hostId);
  }

  private revokeWithinBound(hostId: string, cancelled: AbortSignal | undefined): Promise<void> {
    const removal = this.revokeOldKeys(hostId).then(() => undefined, (err: unknown) => {
      this.deps.log(`[remote] ${hostId}: removing the old key lines failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((resolve) => {
      if (cancelled?.aborted) resolve();
      cancelled?.addEventListener('abort', () => resolve(), { once: true });
      this.attachWaits.set(hostId, resolve);
      timer = setTimeout(() => {
        this.deps.log(`[remote] ${hostId}: removing the old key lines takes longer than ${ATTACH_REVOKE_TIMEOUT_MS} ms; the connect goes on while it runs`);
        resolve();
      }, ATTACH_REVOKE_TIMEOUT_MS);
    });
    return Promise.race([removal, bound]).finally(() => {
      clearTimeout(timer);
      this.attachWaits.delete(hostId);
    });
  }

  /** The oldKeyTrusted notice's Try again: the old key lines' removal alone (D23). */
  retryOldKey(hostId: string): Promise<OldKeyResult> {
    this.sshRecord(hostId);
    return this.revokeOldKeys(hostId);
  }

  /** The removals' lines of the host, for its Show log document. */
  oldKeyLog(hostId: string): readonly string[] {
    return this.oldKeyLogs.get(hostId) ?? [];
  }

  private revokeOldKeys(hostId: string): Promise<OldKeyResult> {
    const joined = this.revokes.get(hostId);
    if (joined) return joined;
    const run = this.runRevoke(hostId).finally(() => this.revokes.delete(hostId));
    this.revokes.set(hostId, run);
    return run;
  }

  // The lines of keys this computer gave up, by the record alone, never by which key files are here now: every retired one, and
  // the shared key's once a check gave it up. The own key in use has no part in it.
  private revocable(record: SshHostRecord): OldLine[] {
    return oldLinesOf(record, record.installedKey?.entry).filter((old) => old.key === 'own' || record.sharedInstalledKey?.givenUp === true);
  }

  // An old line is off the host: the record drops it, and a pair here still holding that key goes, the shared one only once no
  // record signs in with it.
  private async lineRemoved(hostId: string, { key, line }: OldLine): Promise<void> {
    await this.deps.store.dropOldKeyLine(hostId, key, line);
    if (key === 'own') await deleteRemovedKey(this.deps.keySetup, hostId, [line.entry]);
    else await this.pruneSharedKey();
  }

  // A marked record's old lines through ssh.removeAuthorizedKey; the mark goes once none is left, and a kept line keeps it with
  // its cause. A record with no mark is left as it is.
  private async runRevoke(hostId: string): Promise<OldKeyResult> {
    const record = this.sshRecord(hostId);
    if (record.revokePending !== true) return { ok: true };
    const log = this.oldKeyLogger(hostId);
    if (!(await this.keyPresence())) {
      log('Damocles\' home cannot be read, so no key is judged gone and the mark stays');
      return this.oldKeyKept(hostId, { ok: false, code: 'homeUnreadable', params: { file: this.damoclesHome() } });
    }
    const lines = this.revocable(record);
    if (lines.length === 0) {
      this.oldKeyFailures.delete(hostId);
      await this.deps.store.clearRevokePending(hostId);
      this.hostChanged(hostId);
      return { ok: true };
    }
    const connection = this.deps.connection(this.authorityOf(hostId));
    log(connection ? `removing ${lines.length} old key line${lines.length === 1 ? '' : 's'} from ${record.name}` : `${record.name} is not connected`);
    const removals: PasswordlessRemoval[] = [];
    for (const line of lines) {
      removals.push(await removeOldLine({ clientName: this.deps.keySetup.clientName, log }, {
        canRemove: connection?.features.includes(REMOVE_KEY_FEATURE) ?? true,
        remove: (entry) => (connection ? untilClosed(connection, () => connection.control.request('ssh.removeAuthorizedKey', { entry })) : Promise.reject(new HostNotConnectedError(`${record.name} is not connected`))),
        lineRemoved: (removed) => this.lineRemoved(hostId, removed),
      }, line));
    }
    const kept = removals.find((removal): removal is Extract<PasswordlessRemoval, { readonly outcome: 'kept' }> => removal.outcome === 'kept');
    if (kept) {
      log(`the mark stays: ${kept.code}${kept.reason !== undefined ? ` (${kept.reason})` : ''}`);
      return this.oldKeyKept(hostId, { ok: false, code: kept.code, params: await this.oldKeyParams(record, kept) });
    }
    this.oldKeyFailures.delete(hostId);
    // the shared key was given up while these lines went, so its line goes too before anything says they are gone
    if (this.revocable(this.sshRecord(hostId)).length > 0) return this.runRevoke(hostId);
    const file = removals[0]!.file;
    log(`the old key lines are out of ${file}`);
    this.showHostNotice(hostId, { code: OLD_KEY_REMOVED, params: { file } });
    return { ok: true, file };
  }

  // The cause an old line stayed for, which the oldKeyTrusted notice shows until a removal succeeds.
  private oldKeyKept(hostId: string, failure: OldKeyFailure): OldKeyFailure {
    this.oldKeyFailures.set(hostId, failure);
    this.hostChanged(hostId);
    return failure;
  }

  // D23's parameters: the file, the daemon's reason or the file it now keeps keys in, and for another account's file the chown to
  // the user ssh signs in as, when shellQuote takes its parts.
  private async oldKeyParams(record: SshHostRecord, kept: Extract<PasswordlessRemoval, { readonly outcome: 'kept' }>): Promise<Record<string, string>> {
    if (kept.code === 'otherFile') return { file: kept.file, ...(kept.other !== undefined ? { other: kept.other } : {}) };
    const params: Record<string, string> = { file: kept.file, ...(kept.reason !== undefined ? { reason: kept.reason } : {}) };
    if (hostOs(record) === 'win32' || kept.code !== 'ownership') return params;
    try {
      const user = (record.destination.kind === 'address' ? record.destination.user : undefined)
        ?? await sshUser(this.deps.keySetup, { destination: sshDestination(record.destination, this.deps.log), ...(this.deps.sshConfigFile !== undefined ? { configFile: this.deps.sshConfigFile } : {}) });
      if (user === undefined || user === '') return params;
      return { ...params, command: `sudo chown ${PLAIN_USER.test(user) ? user : shellQuote(user)} ${shellQuote(kept.file)}` };
    } catch (err) {
      if (!(err instanceof StageParameterError)) throw err;
      this.deps.log(`[remote] ${record.id}: no command for ${JSON.stringify(kept.file)}: ${err.message}`);
      return params;
    }
  }

  // Each removal's lines reach main's log and the host's Show log document, the newest MAX_OLD_KEY_LOG_LINES kept.
  private oldKeyLogger(hostId: string): (line: string) => void {
    const lines = this.oldKeyLogs.get(hostId) ?? [];
    this.oldKeyLogs.set(hostId, lines);
    return (line) => {
      this.deps.log(`[remote] ${hostId}: old key: ${line}`);
      lines.push(`${new Date().toISOString()} ${line}`);
      if (lines.length > MAX_OLD_KEY_LOG_LINES) lines.splice(0, lines.length - MAX_OLD_KEY_LOG_LINES);
    };
  }

  // Shows a notice main raises for an event rather than an attempt (oldKeyRemoved), in place of one of the same code.
  private showHostNotice(hostId: string, notice: HostNotice): void {
    if (!this.deps.store.host(hostId)) return;
    const notices = this.hostNotices.get(hostId) ?? new Map<HostNotice['code'], HostNoticeState>();
    notices.set(notice.code, { shown: notice, settledAt: notices.get(notice.code)?.settledAt ?? 0, raisedAt: ++this.noticeSequence });
    this.hostNotices.set(hostId, notices);
    this.hostChanged(hostId);
  }

  // The marked SSH records among hostIds, or all of them in the store's order.
  private markedHosts(hostIds?: readonly string[]): string[] {
    const ids = hostIds === undefined ? this.deps.store.hosts().map((record) => record.id) : [...new Set(hostIds)];
    return ids.filter((id) => this.deps.store.sshHost(id)?.revokePending === true);
  }

  /**
   * Replace the keys on {count} hosts on every marked SSH record, or Replace the key now on hostId: the dialog opens
   * ready, its Start runs replaceKeys. Settles once it closed; a batch still running then stops after its host.
   */
  async openReplaceKeys(hostId?: string): Promise<void> {
    const overlay = this.deps.overlay();
    if (!overlay) throw new Error('No window shows the key replacement');
    if (overlay.isOpen('replaceKeys')) return;
    const ids = this.markedHosts(hostId === undefined ? undefined : [hostId]);
    if (ids.length === 0) throw new Error('No saved host trusts a key Damocles no longer has');
    if (this.batch?.phase === 'running') throw new Error('A key replacement runs');
    const batch: KeyBatch = { id: randomUUID(), hostIds: ids, phase: 'ready', stopping: false };
    this.batch = batch;
    for (const id of ids) if (!this.replacements.get(id)?.running) this.replacements.delete(id);
    try {
      await overlay.request({ kind: 'replaceKeys', batch: this.batchSnapshot(batch) });
    } finally {
      if (batch.phase === 'running') batch.stopping = true;
      else if (this.batch === batch) this.batch = undefined;
      // a question of a host still connecting goes to the sign-in banner, unless a Connect dialog shows that host's attempt
      for (const id of ids) if (!this.watching?.has(id)) this.deps.connections.watch(id, false);
    }
  }

  /** The dialog's Start: the open batch runs. */
  startReplaceKeys(batchId: string): void {
    const batch = this.batch;
    if (batch?.id !== batchId || batch.phase !== 'ready') throw new Error('No key replacement waits to start');
    void this.replaceKeys(batch.hostIds).catch((err: unknown) => this.deps.log(`[remote] the key replacement failed: ${err instanceof Error ? err.message : String(err)}`));
  }

  /**
   * Replaces the keys on the marked hosts among hostIds one at a time (D20): each connects when it is not, gets a new key
   * checked, has its old key lines removed, and goes back to the connection it had. A host that cannot be reached stays as it
   * is, and its old lines go on its next connect. One whose old lines a connect removed before its turn gets its new key too,
   * over the connection it has. Resolves the batch as it ended.
   */
  async replaceKeys(hostIds: readonly string[]): Promise<KeyReplacementBatch> {
    let batch = this.batch;
    if (batch?.phase === 'running') throw new Error('A key replacement runs');
    const asked = [...new Set(hostIds)];
    if (!batch || batch.phase !== 'ready' || batch.hostIds.length !== asked.length || batch.hostIds.some((id, index) => id !== asked[index])) {
      batch = { id: randomUUID(), hostIds: this.markedHosts(asked), phase: 'ready', stopping: false };
      this.batch = batch;
    }
    const ids = batch.hostIds;
    batch.phase = 'running';
    for (const id of ids) if (!this.replacements.get(id)?.running) this.replacements.delete(id);
    this.batchChanged();
    for (const [index, hostId] of ids.entries()) {
      // a host forgotten meanwhile rejects here, and no row shows it
      await this.replaceKey(hostId).catch(() => undefined);
      if (batch.stopping && index < ids.length - 1) {
        batch.stoppedAfter = hostId;
        break;
      }
    }
    batch.phase = 'ended';
    batch.stopping = false;
    this.batchChanged();
    this.deps.log(`[remote] the key replacement ended: ${ids.map((id) => `${id} ${this.replacements.get(id)?.state.state ?? 'waiting'}`).join(', ')}`);
    return this.batchSnapshot(batch);
  }

  /** Cancel after this host, or Escape while the batch runs: it stops once the running host ends. */
  stopReplaceKeys(batchId?: string): void {
    const batch = this.batch;
    if (!batch || (batchId !== undefined && batch.id !== batchId) || batch.phase !== 'running' || batch.stopping) return;
    batch.stopping = true;
    this.batchChanged();
  }

  /** Try again in a failed row of the ended batch, while no other row runs: that host alone, marked or not. Resolves the batch after. */
  async retryReplaceKey(hostId: string, batchId?: string): Promise<KeyReplacementBatch> {
    const batch = this.batch;
    if (!batch || (batchId !== undefined && batch.id !== batchId) || batch.phase !== 'ended' || !batch.hostIds.includes(hostId)) throw new Error('No ended key replacement holds this host');
    if (batch.hostIds.some((id) => this.replacements.get(id)?.running)) throw new Error('A host of the key replacement runs');
    if (this.replacementRow(hostId).state !== 'failed') throw new Error('Only a failed host is tried again');
    await this.replaceKey(hostId).catch(() => undefined);
    this.batchChanged();
    return this.batchSnapshot(batch);
  }

  /** The batch as its dialog shows it; undefined while none is open or ran. */
  replaceKeysState(): KeyReplacementBatch | undefined {
    return this.batch && this.batchSnapshot(this.batch);
  }

  private replaceKey(hostId: string): Promise<ReplacementState> {
    return this.operate(this.replacements, hostId, { state: 'running', step: 'connect' }, (update) => this.runReplacement(hostId, update), (_state, result) => result);
  }

  // A connect of the host is under way.
  private connecting(hostId: string): boolean {
    const step = this.deps.connections.attempt(hostId)?.step;
    return step !== undefined && step !== 'connected' && step !== 'failed';
  }

  // Five steps: connect, only for a marked host, then the setup's create, add and check, then the old lines' removal, which runs
  // even when the setup failed, since this computer no longer has those keys. Only a connection the batch started, and that nothing
  // opened meanwhile, ends after.
  private async runReplacement(hostId: string, update: (state: ReplacementState) => void): Promise<ReplacementState> {
    const authority = this.authorityOf(hostId);
    let ours = false;
    try {
      if (this.sshRecord(hostId).revokePending === true && this.connectionOf(hostId) !== 'connected') {
        // a connect the user or a reconnect started
        const joined = this.connecting(hostId);
        if (!joined) this.batchConnects.add(hostId);
        try {
          const attemptId = this.deps.connections.connect(hostId, true, { user: true });
          await (this.deps.connections.outcome(attemptId) ?? Promise.reject(new Error(`The attempt to reach ${hostId} was replaced`)));
        } catch {
          const failure = this.deps.connections.failure(hostId);
          if (failure && NOT_SIGNED_IN.has(failure.code)) return { state: 'pending', reason: failure.code as NonNullable<ReplacementState['reason']> };
          return { state: 'failed', failure: failure ? { kind: 'connect', failure } : { kind: 'threw' } };
        } finally {
          this.batchConnects.delete(hostId);
        }
        ours = !joined;
      }
      update({ state: 'running', step: 'generate' });
      // a connect that removed the old line says so in the notice, which a setup that succeeds drops
      const removedFile = this.hostNotices.get(hostId)?.get(OLD_KEY_REMOVED)?.shown?.params['file'];
      let setup: PasswordlessResult | undefined;
      try {
        setup = await this.setUpPasswordless(hostId);
      } catch (err) {
        this.deps.log(`[remote] ${hostId}: the key replacement's setup failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      const keptBySetup = setup?.ok === true ? setup.removals?.find((removal): removal is Extract<PasswordlessRemoval, { readonly outcome: 'kept' }> => removal.outcome === 'kept') : undefined;
      if (keptBySetup) {
        // the new key works and an old line stayed: the mark stays with the cause, as a connect's removal keeps it
        const failure = this.oldKeyKept(hostId, { ok: false, code: keptBySetup.code, params: await this.oldKeyParams(this.sshRecord(hostId), keptBySetup) });
        return { state: 'failed', failure: { kind: 'oldKey', code: failure.code, params: failure.params } };
      }
      update({ state: 'running', step: 'remove' });
      const revoked = await this.revokeOldKeys(hostId);
      if (setup === undefined) return { state: 'failed', failure: { kind: 'threw' } };
      if (!setup.ok) return { state: 'failed', failure: { kind: 'setup', code: setup.code, params: setup.params, oldKey: revoked } };
      if (!revoked.ok) return { state: 'failed', failure: { kind: 'oldKey', code: revoked.code, params: revoked.params } };
      const file = setup.removals?.[0]?.file ?? revoked.file ?? (typeof removedFile === 'string' ? removedFile : undefined);
      // it signs in with its new key, so nothing asks to set passwordless login up again
      this.dropHostNotice(hostId, OLD_KEY_REMOVED, false);
      return { state: 'replaced', ...(file !== undefined ? { file } : {}) };
    } finally {
      if (ours && !this.deps.hasOpenViews(authority)) await this.deps.disconnect(hostId);
    }
  }

  private batchSnapshot(batch: KeyBatch): KeyReplacementBatch {
    this.revision += 1;
    return {
      batchId: batch.id,
      revision: this.revision,
      phase: batch.phase,
      rows: batch.hostIds.filter((id) => this.deps.store.host(id) !== undefined).map((id) => this.replacementRow(id)),
      ...(batch.stopping && batch.phase === 'running' ? { stopping: true as const } : {}),
      ...(batch.stoppedAfter !== undefined ? { stoppedAfter: batch.stoppedAfter } : {}),
    };
  }

  private replacementRow(hostId: string): KeyReplacementRow {
    const record = this.record(hostId);
    const os = hostOs(record);
    const base = { hostId, name: record.name, destinationLabel: labelOf(record), ...(os !== undefined ? { os } : {}) };
    const run = this.replacements.get(hostId);
    if (!run) return { ...base, state: 'waiting' };
    const { failed, ...state } = run.state;
    if (failed && !run.running) return { ...base, state: 'failed', failure: { kind: 'threw' } };
    if (state.state !== 'running') return { ...base, ...state };
    const prompt = this.runPrompt(hostId);
    const attemptId = state.step === 'connect' && this.connecting(hostId) ? this.deps.connections.attempt(hostId)?.attemptId : undefined;
    return { ...base, state: 'running', step: state.step === 'connect' || state.step === 'remove' ? state.step : this.setupStep(hostId), ...(attemptId !== undefined ? { attemptId } : {}), ...(prompt ? { prompt } : {}) };
  }

  // The running row's step while its setup runs: the first of its steps not done, then the old key's step.
  private setupStep(hostId: string): KeyReplacementStep {
    const steps = this.setups.get(hostId)?.state.steps;
    if (!steps) return 'generate';
    return (['generate', 'install', 'verify'] as const).find((step) => steps[step] !== 'done') ?? 'remove';
  }

  private batchChanged(): void {
    const batch = this.batch;
    const overlay = this.deps.overlay();
    if (batch && overlay?.isOpen('replaceKeys')) overlay.send(OVERLAY_CHANNELS.replaceKeysState, this.batchSnapshot(batch));
  }

  private async runPasswordless(hostId: string, record: SshHostRecord, report: (step: PasswordlessStep, state: PasswordlessStepState) => void, reportRemove: (remove: PasswordlessRun['remove']) => void, run: OperationRun<PasswordlessRun, PasswordlessResult>, unrecordedShared: Omit<InstalledKey, 'file'> | undefined): Promise<PasswordlessResult> {
    const at = Date.now();
    const steps: Record<PasswordlessStep, PasswordlessStepState> = { generate: 'pending', install: 'pending', verify: 'pending' };
    let remove = run.state.remove;
    const progress = (step: PasswordlessStep, state: PasswordlessStepState): void => {
      steps[step] = state;
      report(step, state);
    };
    const removal = (step: { readonly key: PasswordlessOldKey; readonly state: PasswordlessRemoveState } | undefined): void => {
      remove = step;
      reportRemove(step);
    };
    // a run Forget host dropped keeps nothing
    const keep = (outcome: Omit<PasswordlessReport, 'at' | 'steps'>): void => {
      if (this.setups.get(hostId) === run) this.setupReports.set(hostId, { at, steps: { ...steps }, ...(remove !== undefined ? { remove } : {}), ...outcome });
    };
    const connection = this.deps.connection(this.authorityOf(hostId));
    if (!connection) {
      progress('install', 'failed');
      const result: PasswordlessResult = { ok: false, step: 'install', code: 'notConnected', params: {} };
      keep({ result });
      return result;
    }
    // the key lines the record holds as the run starts, the old ones of which the fourth step removes once the key signed in
    let held = this.sshRecord(hostId);
    const usedSharedKey = this.usesSharedKey(held);
    try {
      held = await this.nameOwnKey(held);
    } catch (err) {
      this.deps.log(`[remote] ${hostId}: the key ssh is given could not be named, so the setup leaves it alone: ${err instanceof Error ? err.message : String(err)}`);
      progress('generate', 'failed');
      const result: PasswordlessResult = { ok: false, step: 'generate', code: 'keygenFailed', params: {} };
      keep({ result });
      return result;
    }
    const ownFile = hostKeyFile(this.deps.keySetup.folder, hostId);
    let outcome: KeySetupOutcome;
    try {
      outcome = await setUpPasswordless(this.deps.keySetup, {
        hostId,
        destination: sshDestination(record.destination, this.deps.log),
        ...(this.deps.sshConfigFile !== undefined ? { configFile: this.deps.sshConfigFile } : {}),
        canInstall: connection.features.includes(INSTALL_KEY_FEATURE),
        // a Windows daemon lists the feature but judges no folders (Win32-OpenSSH checks only the file's ACL)
        namesUnsafePath: connection.features.includes(UNSAFE_PATH_FEATURE) && hostOs(record) !== 'win32',
        install: (publicKey): Promise<InstallKeyResult> => untilClosed(connection, () => connection.control.request('ssh.installAuthorizedKey', { publicKey })),
        retire: (line) => this.deps.store.retireInstalledKey(hostId, line, held.identityFile !== undefined && samePath(held.identityFile, ownFile) ? held.identityFile : undefined),
        recordInstalled: (installed) => this.deps.store.recordInstalledKey(hostId, installed),
        recordPasswordless: (identityFile) => this.deps.store.recordPasswordless(hostId, identityFile),
        progress,
        held,
        canRemove: connection.features.includes(REMOVE_KEY_FEATURE),
        remove: (entry): Promise<RemoveKeyResult> => untilClosed(connection, () => connection.control.request('ssh.removeAuthorizedKey', { entry })),
        lineRemoved: (removed) => this.lineRemoved(hostId, removed),
        removal,
        ...(unrecordedShared !== undefined ? { unrecordedShared, recordShared: (line: InstalledKey) => this.deps.store.recordSharedInstalledKey(hostId, line) } : {}),
      });
    } catch (err) {
      // the last step the setup reached failed
      const step = (['verify', 'install', 'generate'] as const).find((reached) => steps[reached] !== 'pending') ?? 'generate';
      steps[step] = 'failed';
      keep({ result: { ok: false, step, code: THREW_CODE[step], params: {} } });
      throw err;
    }
    keep({ result: outcome.result, ...(outcome.installed !== undefined ? { installed: outcome.installed } : {}), ...(outcome.check !== undefined ? { check: outcome.check } : {}) });
    if (outcome.identityFile !== undefined && usedSharedKey) await this.pruneSharedKey();
    this.deps.log(`[remote] ${hostId}: passwordless login ${outcome.result.ok ? 'set up' : `failed at ${outcome.result.step}: ${outcome.result.code}`}`);
    return outcome.result;
  }

  /**
   * What Remove Damocles server lists and offers: the host's running chats and terminals, the other devices it disconnects,
   * and the two undo checkboxes.
   */
  async removalInfo(hostId: string): Promise<RemovalInfo> {
    const record = this.record(hostId);
    const runs = await this.runningWork(hostId);
    const attached = this.deps.connection(this.authorityOf(hostId))?.devices() ?? [];
    return {
      runs,
      offerRemoveKey: record.kind === 'ssh' && namesKeyLine(record),
      offerDisableLinger: record.kind === 'ssh' && record.lingerEnabledByDamocles === true && hostOs(record) !== 'win32',
      otherDevices: attached.filter((device) => !device.self).slice(0, MAX_HOST_DEVICES).map((device) => [...device.deviceName].slice(0, MAX_DEVICE_NAME_LENGTH).join('')),
      ...(record.kind === 'ssh' && record.sharedInstalledKey !== undefined ? this.sharedKeyHosts(hostId) : { sharedKeyHosts: [], sharedKeyHostCount: 0 }),
    };
  }

  // the other records whose ssh signs in with the shared key, by name, which removing its line makes ask for a password
  private sharedKeyHosts(hostId: string): Pick<RemovalInfo, 'sharedKeyHosts' | 'sharedKeyHostCount'> {
    const names = this.deps.store.hosts().filter((other) => other.id !== hostId && this.onSharedKey(other)).map((other) => other.name).sort((a, b) => a.localeCompare(b));
    if (names.length > MAX_SHARED_KEY_HOSTS) this.deps.log(`[remote] ${hostId}: ${names.length - MAX_SHARED_KEY_HOSTS} hosts on the shared key past the ${MAX_SHARED_KEY_HOSTS} the removal lists are left out`);
    return { sharedKeyHosts: names.slice(0, MAX_SHARED_KEY_HOSTS), sharedKeyHostCount: names.length };
  }

  /**
   * Remove Damocles server: the daemon shuts down for it and the host goes offline, then the removal stage runs over ssh; the
   * key and linger are undone only when asked and only when Damocles made them. A call while the host's removal runs joins it.
   */
  async removeServer(hostId: string, options: RemoveServerOptions): Promise<RemoveServerResult> {
    const record = this.record(hostId);
    // the removal stage runs over ssh
    if (record.kind !== 'ssh') return { ok: false, code: 'unsupported', params: {} };
    return this.operate(this.removals, hostId, {}, () => this.runRemoval(hostId, record, options), (_state, result) => ({ result }));
  }

  private async runRemoval(hostId: string, record: SshHostRecord, options: RemoveServerOptions): Promise<RemoveServerResult> {
    const authority = this.authorityOf(hostId);
    const connection = this.deps.connection(authority);
    // the key in use goes too here, from each file that holds its line, with every line waiting for its removal
    const keys: readonly RemovedKey[] = options.removeKey ? [...(record.installedKey ? linesOf(record.installedKey) : []), ...(record.sharedInstalledKey ? [record.sharedInstalledKey] : []), ...(record.retiredKeys ?? [])] : [];
    const disableLinger = options.disableLinger && record.lingerEnabledByDamocles === true;
    this.pendingRemovals.delete(hostId);
    let script: string | undefined;
    const os = hostOs(record) === 'win32' ? 'win32' : 'posix';
    const result = await removeServer({
      connected: () => connection && {
        features: connection.features,
        shutdownForRemoval: async () => {
          // the daemon ends this connection once it released its lock; the host stays offline from then on
          let subscriptions: Array<{ dispose(): void }> = [];
          const closed = new Promise<void>((resolve) => {
            const ended = (): void => {
              for (const subscription of subscriptions) subscription.dispose();
              void this.deps.disconnect(hostId);
              resolve();
            };
            subscriptions = [connection.onClose(ended), connection.onLost(ended)];
          });
          try {
            const { runKey } = await connection.control.request('shutdownForRemoval', {});
            return { runKey, closed };
          } catch (err) {
            // a refused shutdown leaves the host connected, and a later drop is an ordinary one
            for (const subscription of subscriptions) subscription.dispose();
            throw err;
          }
        },
      },
      os,
      ...(record.settings.installFolder !== undefined ? { installFolder: record.settings.installFolder } : {}),
      ...(typeof record.previousInstallFolder === 'string' ? { previousInstallFolder: record.previousInstallFolder } : {}),
      keys,
      runStage: (stage) => {
        script = stage;
        return this.deps.runFixedStage(hostId, stage);
      },
      log: this.deps.log,
    }, { disableLinger });
    return this.removalEnded(hostId, { script, os, keys, disableLinger }, result);
  }

  // the host's running chats and terminals from its daemon's listRuns, as a confirmation lists them
  private async runningWork(hostId: string): Promise<RemovalRun[]> {
    const connection = this.deps.connection(this.authorityOf(hostId));
    if (!connection) throw new Error(`${this.record(hostId).name} is not connected`);
    const { runs } = await connection.control.request('listRuns', {});
    const projects = new Map(this.deps.projects(hostId).map((project) => [project.folderKey, project.key]));
    return runs.slice(0, MAX_OVERLAY_ITEMS).map((run) => {
      const projectKey = run.projectKey === '' ? undefined : projects.get(run.projectKey);
      return { kind: run.kind, id: run.id, title: shownLabel(run.title) ?? '', state: run.state, ...(projectKey !== undefined ? { projectKey } : {}) };
    });
  }

  /** What Convert to WSL 2 lists before the user confirms: the distro's running chats and terminals, which the shutdown ends. */
  async conversionInfo(hostId: string): Promise<{ readonly runs: readonly RemovalRun[] }> {
    this.wslRecord(hostId);
    return { runs: await this.runningWork(hostId) };
  }

  /**
   * Convert to WSL 2, after the user confirmed: the daemon shuts down, wsl.exe converts the distro, and it connects again. A
   * call while the distro's conversion runs joins it; a distro the list shows on WSL 2 is refused.
   */
  async convertToWsl2(hostId: string): Promise<void> {
    const record = this.wslRecord(hostId);
    const joined = this.conversions.get(hostId)?.running;
    if (joined) {
      await joined;
      return;
    }
    const listed = (await this.refreshDistros()).find((distro) => distro.distro === record.distro);
    if (listed?.version !== 1) throw new Error(`${record.distro} is not a WSL 1 distro wsl.exe lists`);
    await this.operate(this.conversions, hostId, INITIAL_CONVERSION, (update) => convertToWsl2({
      shutDown: async () => {
        const connection = this.deps.connection(this.authorityOf(hostId));
        if (connection) await shutDownNow(connection, this.deps.log);
        // nothing reconnects the stopped daemon until the conversion connects it again
        await this.deps.disconnect(hostId);
      },
      setVersion: this.deps.setWslVersion,
      reconnect: async () => {
        const outcome = this.deps.connections.outcome(this.deps.connections.connect(hostId, false, { user: true }));
        if (!outcome) throw new Error(`The attempt to reach ${hostId} was replaced`);
        await outcome;
      },
      log: this.deps.log,
    }, record.distro, update).finally(() => {
      // the card shows the version wsl.exe lists now
      void this.refreshDistros().then(() => this.hostsChanged()).catch((err: unknown) => this.deps.log(`[remote] showing the distros after the conversion failed: ${String(err)}`));
    }), (state, result) => ({ ...state, result }));
  }

  /** What Rebuild Container lists before the user confirms: the container's running chats and terminals; none while not connected. */
  async rebuildInfo(hostId: string): Promise<{ readonly runs: readonly RemovalRun[] }> {
    this.devcontainerRecord(hostId);
    return { runs: this.deps.connection(this.authorityOf(hostId)) ? await this.runningWork(hostId) : [] };
  }

  /**
   * Rebuild Container, after the user confirmed: the trust gate, the daemon's shutdown, `devcontainer up
   * --remove-existing-container`, then a connect under the same key. A call while the container's rebuild runs joins it.
   */
  async rebuildContainer(hostId: string): Promise<void> {
    // the container up replaces, which a failed up may have left in place
    const previous = this.devcontainerRecord(hostId);
    await this.operate(this.rebuilds, hostId, INITIAL_REBUILD, (update) => rebuildContainer({
      passGate: () => this.deps.containerGate(hostId),
      shutDown: async () => {
        const connection = this.deps.connection(this.authorityOf(hostId));
        if (connection) await shutDownNow(connection, this.deps.log);
        // nothing reconnects the stopped daemon until the rebuild connects it again
        await this.deps.disconnect(hostId);
      },
      up: (onLog) => this.deps.containerUp(hostId, true, onLog),
      oldContainerKept: async () => {
        const state = await this.inspectState(previous);
        if (state === 'unknown') throw new Error(`${previous.engine} could not say whether the container ${hostId} had is still there`);
        return state !== 'missing';
      },
      reconnect: async () => {
        const outcome = this.deps.connections.outcome(this.deps.connections.connect(hostId, false, { user: true }));
        if (!outcome) throw new Error(`The attempt to reach ${hostId} was replaced`);
        await outcome;
      },
      log: this.deps.log,
    }, update).finally(() => {
      void this.refreshContainers().then(() => this.hostsChanged()).catch((err: unknown) => this.deps.log(`[remote] showing the containers after the rebuild failed: ${String(err)}`));
    }), (state, result) => ({ ...state, result }));
  }

  /** The running containers of this computer or of the saved SSH host via, as the attach list shows them. */
  async listContainers(via: string | undefined): Promise<ContainerListResult> {
    if (via !== undefined) this.sshRecord(via);
    if (via !== undefined && !this.deps.connection(this.authorityOf(via))) return { ok: false, code: 'notConnected' };
    const engine = this.deps.containerEngine();
    const side = this.deps.containerSide(via);
    let listed;
    try {
      listed = await side.list(engine);
    } catch (err) {
      if (err instanceof SshConnectError && err.code === 'containerFeatureMissing') return { ok: false, code: 'containerFeatureMissing' };
      throw err;
    }
    if (listed.result === 'engineMissing') return { ok: false, code: 'containerEngineMissing' };
    if (listed.code !== 0) return { ok: false, code: 'listFailed', message: shownMessage(listed.stderr) };
    const rows = parsePs(listed.stdout);
    const inspected = rows.length === 0 ? [] : await side.inspect(engine, rows.map((row) => row.id)).then((ran) => (ran.result === 'ran' && ran.code === 0 ? parseInspect(ran.stdout) : []));
    const names = new Set<string>();
    const containers: RunningContainer[] = rows.map((row) => {
      const user = inspected.find((container) => container.id === row.id)?.user;
      const hostId = this.deps.store.containerHost(attachKey(via, row.name))?.id;
      const prefillName = this.uniquePrefill(row.name, names);
      return { ...row, prefillName, ...(user !== undefined ? { user } : {}), ...(hostId !== undefined ? { hostId } : {}) };
    });
    return { ok: true, engine, containers };
  }

  /** This computer's folder picker for a folder holding a devcontainer configuration; null on cancel. */
  async pickContainerFolder(): Promise<ContainerFolderPick | null> {
    const folder = await this.deps.pickLocalFolder();
    return folder === undefined ? null : this.containerFolder(undefined, folder);
  }

  /** A folder of the SSH host via's folder browser, checked for a devcontainer configuration there. */
  async checkContainerFolder(via: string, folder: string): Promise<ContainerFolderPick> {
    this.sshRecord(via);
    if (!this.deps.connection(this.authorityOf(via))) return { ok: false, code: 'notConnected', folder };
    return this.containerFolder(via, folder);
  }

  private async containerFolder(via: string | undefined, folder: string): Promise<ContainerFolderPick> {
    const configPath = await this.deps.containerSide(via).config(folder);
    if (configPath === null) return { ok: false, code: 'noDevcontainerConfig', folder };
    const hostId = this.deps.store.containerHost(await this.devcontainerKeyOf(via, folder, configPath))?.id;
    return { ok: true, folder, configPath, prefillName: this.deps.store.uniqueName(devcontainerNameSource(folder, via)), ...(hostId !== undefined ? { hostId } : {}) };
  }

  // The key of a folder and its configuration by their folder keys where the CLI runs, so one folder however it is spelled
  // (a drive letter's case on Windows) is one record, as the CLI's own container labels make it one container.
  private async devcontainerKeyOf(via: string | undefined, folder: string, configPath: string): Promise<string> {
    const [folderKey, configKey] = await Promise.all([this.deps.cliFolderKey(via, folder), this.deps.cliFolderKey(via, configPath)]);
    return devcontainerKey(via, folderKey, configKey);
  }

  // A container's name made a host name: refused characters removed, and unique among the hosts and the rows listed before.
  private uniquePrefill(name: string, taken: Set<string>): string {
    let candidate = this.deps.store.uniqueName(name);
    for (let n = 2; taken.has(candidate.toLocaleLowerCase('en')); n++) candidate = this.deps.store.uniqueName(`${name} ${n}`);
    taken.add(candidate.toLocaleLowerCase('en'));
    return candidate;
  }

  // An attach from the list: the running container by its id, recorded under its name's key on its first attach.
  private async startAttach(containerId: string, via: string | undefined, user: 'configured' | 'root', name: string): Promise<ConnectStartResult> {
    if (via !== undefined) this.sshRecord(via);
    const listed = await this.listContainers(via);
    const row = listed.ok ? listed.containers.find((container) => container.id === containerId) : undefined;
    if (!listed.ok || !row) throw new Error('The engine lists no such running container');
    const existing = this.deps.store.containerHost(attachKey(via, row.name));
    if (existing) {
      // the container's record keeps its name; the user is this attach's choice, and a connection as another user ends, so the
      // user the card names is the one that runs
      const switched = existing.user !== user;
      await this.deps.store.setContainerUser(existing.id, user);
      // a connect before the ended attempt settled would join it and end cancelled
      if (switched && this.deps.connection(this.authorityOf(existing.id))) await this.deps.disconnect(existing.id);
      return { ok: true, attemptId: this.connectWatched(existing.id), hostId: existing.id };
    }
    const added = await this.deps.store.addContainerHost({ key: attachKey(via, row.name), ...(via !== undefined ? { via } : {}), engine: listed.engine, origin: 'attach', containerName: row.name, user }, name);
    if (!added.ok) return { ok: false, reason: 'name', check: added.check };
    this.hostsChanged();
    return { ok: true, attemptId: this.connectWatched(added.host.id), hostId: added.host.id };
  }

  // A folder with a devcontainer configuration: recorded under its key on the first build; once connected, its workspace folder
  // opens as the project and the dialog closes.
  private async startDevcontainer(folder: string, via: string | undefined, name: string): Promise<ConnectStartResult> {
    const record = await this.devcontainerHost(folder, via, name);
    if (!record.ok) return { ok: false, reason: 'name', check: record.check };
    const attemptId = this.connectWatched(record.host.id);
    void this.openWhenConnected(record.host.id, attemptId);
    return { ok: true, attemptId, hostId: record.host.id };
  }

  /**
   * The devcontainer record of a folder on this computer or the SSH host via, made under name on first use (a unique prefill
   * from the folder when name is absent). Throws for a folder without a configuration.
   */
  async devcontainerHost(folder: string, via: string | undefined, name?: string): Promise<{ readonly ok: true; readonly host: ContainerHostRecord } | { readonly ok: false; readonly check: NameCheck }> {
    if (via !== undefined) this.sshRecord(via);
    const picked = await this.containerFolder(via, folder);
    if (!picked.ok) throw new Error(`${folder} has no devcontainer configuration`);
    const key = await this.devcontainerKeyOf(via, folder, picked.configPath);
    const existing = this.deps.store.containerHost(key);
    if (existing) return { ok: true, host: existing };
    const added = await this.deps.store.addContainerHost({ key, ...(via !== undefined ? { via } : {}), engine: this.deps.containerEngine(), origin: 'devcontainer', workspaceFolder: folder, configPath: picked.configPath }, name ?? picked.prefillName);
    if (!added.ok) return { ok: false, check: added.check };
    this.hostsChanged();
    return { ok: true, host: added.host };
  }

  /**
   * Once the attempt connected, the devcontainer's workspace folder opens as its project and the Connect dialog showing the
   * host closes; resolves the project key. Undefined when the attempt failed (its timeline shows why) or the folder did not
   * open, which the attempt then shows as its folderFailure. A call while the attempt's opening runs joins it.
   */
  openWhenConnected(hostId: string, attemptId: string): Promise<string | undefined> {
    const joined = this.folderOpenings.get(attemptId);
    if (joined) return joined;
    const outcome = this.deps.connections.outcome(attemptId);
    if (!outcome) return Promise.resolve(undefined);
    const opening = this.openFolderOnce(hostId, attemptId, outcome).finally(() => this.folderOpenings.delete(attemptId));
    this.folderOpenings.set(attemptId, opening);
    return opening;
  }

  private async openFolderOnce(hostId: string, attemptId: string, outcome: Promise<void>): Promise<string | undefined> {
    try {
      await outcome;
    } catch {
      // the attempt shows its own failure in the timeline
      return undefined;
    }
    this.deps.connections.setFolderFailed(attemptId, false);
    let projectKey: string;
    try {
      projectKey = await this.deps.openContainerFolder(hostId);
    } catch (err) {
      this.deps.log(`[remote] ${hostId}: opening the container's folder failed: ${err instanceof Error ? err.message : String(err)}`);
      this.deps.connections.setFolderFailed(attemptId, true);
      return undefined;
    }
    const dialog = this.dialog;
    if (dialog?.host === hostId) {
      dialog.opened = projectKey;
      dialog.withdraw.abort();
    }
    return projectKey;
  }

  // Each container record's state from its engine: running, stopped or missing; unknown while its SSH host is away.
  private async refreshContainers(): Promise<void> {
    await Promise.all(this.deps.store.hosts().filter((record): record is ContainerHostRecord => record.kind === 'container').map(async (record) => {
      const state = await this.inspectState(record).catch((err: unknown) => {
        this.deps.log(`[remote] inspecting the container of ${record.id} failed: ${err instanceof Error ? err.message : String(err)}`);
        return 'unknown' as const;
      });
      this.containerStates.set(record.id, state);
    }));
  }

  private async inspectState(record: ContainerHostRecord): Promise<ContainerState> {
    if (record.via !== undefined && !this.deps.connection(this.authorityOf(record.via))) return 'unknown';
    if (record.containerId === undefined) return 'missing';
    const ran = await this.deps.containerSide(record.via).inspect(record.engine, [record.containerId]);
    if (ran.result === 'engineMissing') return 'unknown';
    if (ran.code !== 0) return 'missing';
    const found = parseInspect(ran.stdout).find((container) => container.id === record.containerId);
    return found === undefined ? 'missing' : found.running ? 'running' : 'stopped';
  }

  private containerInfo(record: ContainerHostRecord): ContainerHostInfo {
    const via = record.via === undefined ? undefined : this.deps.store.host(record.via);
    const connected = this.connectionOf(record.id) === 'connected';
    return {
      origin: record.origin,
      ...(record.image !== undefined ? { image: record.image } : {}),
      state: connected ? 'running' : (this.containerStates.get(record.id) ?? 'unknown'),
      ...(via ? { via: { hostId: via.id, name: via.name } } : {}),
      engine: record.engine,
      ...(record.workspaceFolder !== undefined ? { workspaceFolder: record.workspaceFolder } : {}),
      ...(record.configPath !== undefined ? { configPath: record.configPath } : {}),
      ...(record.containerName !== undefined ? { containerName: record.containerName } : {}),
      ...(record.user !== undefined ? { user: record.user } : {}),
      ...(record.withoutDataVolume ? { withoutDataVolume: true } : {}),
    };
  }

  private devcontainerRecord(hostId: string): ContainerHostRecord {
    const record = this.record(hostId);
    if (record.kind !== 'container' || record.origin !== 'devcontainer') throw new Error(`The host ${hostId} is no devcontainer`);
    return record;
  }

  private sshRecord(hostId: string): SshHostRecord {
    const record = this.record(hostId);
    if (record.kind !== 'ssh') throw new Error(`The host ${hostId} is no SSH host`);
    return record;
  }

  private wslRecord(hostId: string): Extract<HostRecord, { readonly kind: 'wsl' }> {
    const record = this.record(hostId);
    if (record.kind !== 'wsl') throw new Error(`The host ${hostId} is no WSL distro`);
    return record;
  }

  /**
   * Try again after daemonRunning or terminalHostRunning: the same removal stage over a fresh ssh, which reaches the target
   * without attaching or starting a daemon; the stage checks the daemon's lock and the terminal hosts again. A call while the
   * host's removal runs joins it.
   */
  async retryRemoval(hostId: string): Promise<RemoveServerResult> {
    this.record(hostId);
    const joined = this.removals.get(hostId)?.running;
    if (joined) return joined;
    const pending = this.pendingRemovals.get(hostId);
    if (!pending) throw new Error('No removal of this host waits to be tried again');
    this.pendingRemovals.delete(hostId);
    return this.operate(this.removals, hostId, {}, async () => {
      const result = await runRemovalStage({ runStage: (stage) => this.deps.runFixedStage(hostId, stage), log: this.deps.log, os: pending.os }, pending.script);
      return this.removalEnded(hostId, pending, result);
    }, (_state, result) => ({ result }));
  }

  /**
   * Make private on a host whose ~/.damocles stage 1 refused, after its confirmation: the read repair (D16) or the write
   * repair (D17) stops the host reconnecting, runs its stage over the host's transport and connects again as a connect the user
   * started. A call while the host's repair runs joins it; one after a run that failed goes on from what the runs before it did.
   * again: Try again of the failed run, which only connects once a stage did its work, so no fresh folder moves without its own
   * confirmation.
   */
  async makePrivate(hostId: string, mode: FolderRepairMode, again = false): Promise<FolderRepairResult> {
    const record = this.record(hostId);
    const refusal = this.deps.connections.failure(hostId);
    const refused = refusal?.code === 'folderNotPrivate' || refusal?.code === 'repairPending' ? refusal.params['folder'] : undefined;
    const before = this.carriedRepairs.get(hostId);
    // confirmed for a refusal other than the one the stage answered, which came after it, the folder needs the stage again
    const connectOnly = before?.settled === mode && (again || refused === undefined || refusal === before.refusal);
    const folder = typeof refused === 'string' ? refused : before?.folder ?? '~/.damocles';
    const steps = Object.fromEntries(FOLDER_REPAIR_STEPS[mode].map((step) => [step, connectOnly && step !== 'connect' ? 'done' as const : 'pending' as const]));
    const { installFolder } = record.settings;
    // versionsDeleted is said of the folder the stage ran with, whatever the host's settings name by now
    const stageFolder = connectOnly ? before.installFolder : installFolder;
    const initial: RepairState = {
      mode,
      folder,
      steps,
      ...(mode === 'write' && stageFolder !== undefined ? { installFolder: stageFolder } : {}),
      ...(connectOnly && before.history.quarantine !== undefined ? { quarantine: before.history.quarantine } : {}),
      ...(connectOnly && before.versionsDeleted ? { versionsDeleted: true } : {}),
    };
    return this.operate(this.repairs, hostId, initial, async (update, run) => {
      const { signal } = (run.controller = new AbortController());
      const log = this.repairLogger(hostId, before !== undefined);
      log(before === undefined ? `Make private (${mode}) of ${folder} on ${record.name}` : `Try again (${mode})${connectOnly ? ': only the connect is left' : ` of ${folder}`}`);
      if (refusal !== before?.refusal && refusal?.code === 'folderNotPrivate') log(`the refusal's cause: ${String(refusal.params['entry'])} (${String(refusal.params['access'])} by ${String(refusal.params['whoKind'])} ${String(refusal.params['whoName'] ?? '')})`);
      if (refusal !== before?.refusal && refusal?.code === 'repairPending') log(`the refusal: a repair is pending${refusal.params['hosts'] ? `, other machines named: ${String(refusal.params['hosts'])}` : ''}`);
      const history = before?.history ?? {};
      const connecting: ConnectRepairedDeps = {
        signal,
        connect: async () => {
          const attemptId = this.deps.connections.connect(hostId, false, { user: true });
          update({ ...run.state, connectAttempt: attemptId });
          await (this.deps.connections.outcome(attemptId) ?? Promise.reject(new Error(`The attempt to reach ${hostId} was replaced`)));
        },
        progress: (step, state) => update({ ...run.state, steps: { ...run.state.steps, [step]: state } }),
        log,
      };
      const e2e = this.deps.e2eRepairStage;
      const repair = mode === 'write' ? makePrivateWrite : makePrivateRead;
      const end = connectOnly ? await connectRepaired(connecting, history) : await repair({
        ...connecting,
        os: hostOs(record) === 'win32' ? 'win32' : 'posix',
        earlier: carryRepair(history, refusalEvidence(refusal)),
        ...(installFolder !== undefined ? { installFolder } : {}),
        ...(typeof record.previousInstallFolder === 'string' ? { previousInstallFolder: record.previousInstallFolder } : {}),
        disconnect: () => this.deps.disconnect(hostId),
        runStage: (script, onLine) => {
          if (mode === 'write' && e2e !== undefined) {
            for (const line of e2e.lines) onLine?.(line);
            return Promise.resolve(e2e);
          }
          return this.deps.runFixedStage(hostId, script, onLine);
        },
        ...(record.kind === 'container' ? { unsharedFolder: () => this.unsharedFolder(record, log) } : {}),
        quarantine: (path) => update({ ...run.state, quarantine: path }),
        versionsDeleted: () => update({ ...run.state, versionsDeleted: true }),
      });
      // a host forgotten meanwhile keeps nothing
      if (this.repairs.get(hostId) !== run) return end.result;
      if (end.result.ok) this.carriedRepairs.delete(hostId);
      else {
        this.carriedRepairs.set(hostId, {
          history: end.history,
          folder,
          refusal: connectOnly ? before.refusal : refusal,
          ...(end.settled ? { settled: mode } : {}),
          ...(run.state.steps.quarantine === 'done' && run.state.versionsDeleted ? { versionsDeleted: true } : {}),
          ...(run.state.installFolder !== undefined ? { installFolder: run.state.installFolder } : {}),
        });
      }
      return end.result;
    }, (state, result) => ({ ...state, ...this.repairConnect(hostId, state), result }));
  }

  /** Cancel of the host's Make private as a whole: it takes no further step, and the ssh of the one it is in ends. */
  cancelRepair(hostId: string): void {
    this.record(hostId);
    const run = this.repairs.get(hostId);
    if (!run?.running) return;
    run.controller?.abort();
    const attempt = this.deps.connections.attempt(hostId);
    if (attempt !== undefined) this.cancel(attempt.attemptId);
  }

  // An engine that cannot be asked leaves every other machine's record counting, and its failure to the stage.
  private async unsharedFolder(record: ContainerHostRecord, log: (line: string) => void): Promise<string | undefined> {
    try {
      const folder = await unsharedDataFolder(this.deps.containerSide(record.via), record);
      if (folder !== undefined) log(`no other running container mounts ${folder}, so records of other host names in it are of containers that are gone`);
      return folder;
    } catch (err) {
      log(`asking ${record.engine} which containers mount the data volume failed: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /** The host's latest passwordless setup, for its Show log document. */
  setupReport(hostId: string): PasswordlessReport | undefined {
    return this.setupReports.get(hostId);
  }

  /** The latest repair's lines on the host, for its Show log document. */
  repairLog(hostId: string): readonly string[] {
    const log = this.repairLogs.get(hostId);
    return log === undefined ? [] : [...log.first, ...log.later];
  }

  // A new repair starts the host's log afresh, and a Try again goes on in it without pushing out the first run's lines, which name
  // what was deleted or moved. Each line also reaches main's log.
  private repairLogger(hostId: string, again: boolean): (line: string) => void {
    const kept = (again ? this.repairLogs.get(hostId) : undefined) ?? { first: [], later: [] };
    const lines = again ? kept.later : kept.first;
    this.repairLogs.set(hostId, kept);
    return (line) => {
      this.deps.log(`[remote] ${hostId}: repair: ${line}`);
      if (this.repairLogs.get(hostId) !== kept) return;
      lines.push(`${new Date().toISOString()} ${line}`);
      if (lines.length > MAX_REPAIR_LOG_LINES) lines.splice(0, lines.length - MAX_REPAIR_LOG_LINES);
    };
  }

  /** The host's operations as the overlay shows them. */
  operations(hostId: string): HostOperations {
    this.record(hostId);
    return this.snapshotOf(hostId);
  }

  /** A Connect dialog or Settings closed: once neither shows, every run that ended goes, and a running one stays for the next. */
  dropUnshownRuns(): void {
    if (this.showsHosts()) return;
    for (const runs of [this.setups, this.removals, this.conversions, this.rebuilds, this.repairs] as const) for (const [hostId, run] of runs) if (!run.running) runs.delete(hostId);
  }

  // Starts the host's run, or joins the one running. Each change reaches the open overlay as the host's whole snapshot, the
  // run's end before its call answers.
  private operate<S extends { readonly failed?: true }, T>(
    runs: Map<string, OperationRun<S, T>>,
    hostId: string,
    initial: S,
    body: (update: (state: S) => void, run: OperationRun<S, T>) => Promise<T>,
    ended: (state: S, result: T) => S,
  ): Promise<T> {
    const joined = runs.get(hostId)?.running;
    if (joined) return joined;
    const run: OperationRun<S, T> = { state: initial, running: undefined };
    runs.set(hostId, run);
    // a run Forget host dropped shows nowhere
    const update = (state: S): void => {
      run.state = state;
      if (runs.get(hostId) === run) this.operationsChanged(hostId);
    };
    const settle = (state: S): void => {
      run.running = undefined;
      update(state);
      this.dropUnshownRuns();
    };
    this.operationsChanged(hostId);
    const running = body(update, run);
    run.running = running;
    void running.then((result) => settle(ended(run.state, result)), () => settle({ ...run.state, failed: true }));
    return running;
  }

  private showsHosts(): boolean {
    const overlay = this.deps.overlay();
    return overlay?.isOpen('connect') === true || overlay?.isOpen('settings') === true;
  }

  private operationsChanged(hostId: string): void {
    if (this.showsHosts()) this.deps.overlay()?.send(OVERLAY_CHANNELS.hostsOperationsChanged, this.snapshotOf(hostId));
    if (this.batch?.hostIds.includes(hostId)) this.batchChanged();
  }

  private snapshotOf(hostId: string): HostOperations {
    const passwordless = this.setups.get(hostId)?.state;
    const removal = this.removals.get(hostId);
    const conversion = this.conversions.get(hostId)?.state;
    const rebuild = this.rebuilds.get(hostId)?.state;
    const repair = this.repairs.get(hostId);
    const prompt = removal?.running ? this.runPrompt(hostId) : undefined;
    this.revision += 1;
    return {
      hostId,
      revision: this.revision,
      ...(passwordless ? { passwordless } : {}),
      ...(removal ? { removal: { ...removal.state, ...(prompt ? { prompt } : {}) } } : {}),
      ...(conversion ? { conversion } : {}),
      ...(rebuild ? { rebuild } : {}),
      ...(repair ? { repair: this.repairOf(hostId, repair) } : {}),
    };
  }

  // A repair as the overlay shows it: while it runs, the steps of the connect it started as they stand now, and the question its ssh
  // waits on.
  private repairOf(hostId: string, repair: OperationRun<RepairState, FolderRepairResult>): FolderRepairRun {
    const { connectAttempt: _connectAttempt, ...state } = repair.state;
    if (!repair.running) return state;
    const prompt = this.runPrompt(hostId);
    return { ...state, ...this.repairConnect(hostId, repair.state), ...(prompt ? { prompt } : {}) };
  }

  // The steps of the connect a repair started, while that is still the host's attempt.
  private repairConnect(hostId: string, { connectAttempt }: RepairState): Pick<FolderRepairRun, 'connect'> {
    const attempt = this.deps.connections.attempt(hostId);
    return attempt !== undefined && attempt.attemptId === connectAttempt ? { connect: { step: attempt.step, visited: attempt.visited } } : {};
  }

  // The question a removal, a repair or a batch row's ssh waits on, which the host's attempt holds, within the overlay's bounds.
  private runPrompt(hostId: string): RunPrompt | undefined {
    const attempt = this.deps.connections.attempt(hostId);
    const step = attempt && parseConnectStep(attempt);
    return step?.prompt && { attemptId: step.attemptId, ...step.prompt };
  }

  // Damocles' master connection ends whatever the outcome, so no session stays signed in with a key the removal took away.
  // The host store forgets what the stage undid; a stage that refused with daemonRunning or terminalHostRunning stays ready to
  // be tried again.
  private async removalEnded(hostId: string, removal: { readonly script: string | undefined; readonly os: RemoveServerDeps['os']; readonly keys: readonly RemovedKey[]; readonly disableLinger: boolean }, result: RemoveServerResult): Promise<RemoveServerResult> {
    await this.deps.exitControlMaster(hostId);
    if (!result.ok && (result.code === 'daemonRunning' || result.code === 'terminalHostRunning') && removal.script !== undefined) this.pendingRemovals.set(hostId, { ...removal, script: removal.script });
    if (result.ok) {
      if (removal.keys.length > 0) {
        await this.forgetRemovedKeys(hostId, removal.keys);
        this.oldKeyFailures.delete(hostId);
        this.dropHostNotice(hostId, KEY_REFUSED, true);
      }
      if (removal.disableLinger && !result.notices.some((notice) => notice.code === 'lingerFailed')) await this.deps.store.clearLingerEnabled(hostId);
    }
    return result;
  }

  // The record forgets these lines alone, since a key or a file set up between a refused stage and its Try again was not in the
  // script; then the pair of a removed own key goes, unless a line of it is left, and the shared pair once nothing signs in with it.
  private async forgetRemovedKeys(hostId: string, removed: readonly RemovedKey[]): Promise<void> {
    const record = this.sshRecord(hostId);
    const { identityFile, installedKey, sharedInstalledKey } = record;
    const given = identityFile === undefined ? undefined : isSharedKeyFile(this.deps.keySetup.folder, identityFile) ? sharedInstalledKey : installedKey;
    await this.deps.store.forgetKeyLines(hostId, removed, given !== undefined ? { entry: given.entry, identityFile: identityFile! } : undefined);
    const inUse = this.sshRecord(hostId).installedKey?.entry;
    await deleteRemovedKey(this.deps.keySetup, hostId, removed.map((line) => line.entry).filter((entry) => entry !== inUse));
    if (this.usesSharedKey(record)) await this.pruneSharedKey();
  }

  /**
   * Forget host: this computer keeps nothing of it: its record, projects and trust, its remembered answers, session mirror,
   * browser profile, remote-state.json entries and own key pair. A connected or connecting host is disconnected first; its daemon keeps
   * running. An SSH host's containers go first, the same way, since none connects without it. Every step runs after a failed
   * one; a failure keeps the records, so the host still shows and Forget host run again removes what is left. Their editor
   * tabs close once the records are gone, after the unsaved text questions, whose Cancel leaves everything as it was.
   */
  async forget(hostId: string): Promise<void> {
    const usedSharedKey = this.usesSharedKey(this.record(hostId));
    const ids = [...this.deps.store.containersVia(hostId).map((container) => container.id), hostId];
    const closeTabs = await this.deps.confirmCloseTabs(ids);
    if (!closeTabs) {
      this.deps.log(`[remote] Forget host of ${hostId} cancelled at an unsaved editor`);
      return;
    }
    const failures: unknown[] = [];
    for (const id of ids) failures.push(...(await this.forgetLocally(id)));
    if (failures.length > 0) throw failures[0];
    // one write drops the host's record and its containers'
    await this.deps.store.forgetHost(hostId);
    if (usedSharedKey) await this.pruneSharedKey();
    closeTabs();
    this.deps.log(`[remote] forgot the host ${hostId}`);
  }

  // Everything of the host but its store record: its runs, attempt, connection, remembered answers and local data; the
  // failures of the steps, each run whatever an earlier one did.
  private async forgetLocally(hostId: string): Promise<unknown[]> {
    // the local data step waits for this setup and any started before the disconnect, after which a setup generates no key
    const setupBefore = this.setups.get(hostId)?.running;
    this.pendingRemovals.delete(hostId);
    this.setups.delete(hostId);
    this.removals.delete(hostId);
    this.conversions.delete(hostId);
    this.rebuilds.delete(hostId);
    this.repairs.get(hostId)?.controller?.abort();
    this.repairs.delete(hostId);
    this.carriedRepairs.delete(hostId);
    this.repairLogs.delete(hostId);
    this.setupReports.delete(hostId);
    this.containerStates.delete(hostId);
    this.replacements.delete(hostId);
    this.oldKeyFailures.delete(hostId);
    this.oldKeyLogs.delete(hostId);
    const failures: unknown[] = [];
    for (const step of [() => this.deps.disconnect(hostId), () => this.deps.connections.forget(hostId), () => this.deps.deleteRememberedSecrets(hostId), () => this.deps.forgetLocalData(hostId, Promise.allSettled([setupBefore, this.setups.get(hostId)?.running]).then(() => undefined))]) {
      try {
        await step();
      } catch (err) {
        this.deps.log(`[remote] forgetting the host ${hostId}: ${err instanceof Error ? err.message : String(err)}`);
        failures.push(err);
      }
    }
    // once its attempts were forgotten, so none raises a notice again
    this.hostNotices.delete(hostId);
    return failures;
  }

  openSettings(hostId: string): void {
    this.record(hostId);
    this.deps.openSettings(hostId);
  }

  checkName(name: string, hostId: string | undefined): NameCheck {
    if (hostId !== undefined) this.record(hostId);
    return this.deps.store.checkName(name, hostId);
  }

  async rename(hostId: string, name: string): Promise<NameCheck> {
    const previous = this.record(hostId).name;
    const check = await this.deps.store.renameHost(hostId, name);
    if (check.ok) this.deps.renamed(hostId, previous);
    return check;
  }

  parse(input: string): HostParseResult {
    const parsed = this.deps.parse(input);
    if (!parsed.ok) return { ok: false, refused: parsed.refused, reason: parsed.reason };
    const { destination } = parsed;
    const prefillName = prefillHostName(destination.host);
    return { ok: true, destinationLabel: destinationLabel(destination), options: destination.options, prefillName, nameCheck: this.deps.store.checkName(prefillName) };
  }

  async start(target: ConnectTarget): Promise<ConnectStartResult> {
    if ('hostId' in target) {
      const record = this.record(target.hostId);
      const attemptId = this.connectWatched(target.hostId);
      if (record.kind === 'container' && record.origin === 'devcontainer') void this.openWhenConnected(target.hostId, attemptId);
      return { ok: true, attemptId, hostId: target.hostId };
    }
    if ('distro' in target) return this.startDistro(target.distro, target.name);
    if ('attach' in target) return this.startAttach(target.attach, target.via, target.user, target.name);
    if ('devcontainer' in target) return this.startDevcontainer(target.devcontainer, target.via, target.name);
    let added;
    if ('alias' in target) {
      // only a Host alias of the user's config, which ssh resolves itself
      if (!(await this.configAliases()).includes(target.alias)) throw new Error('The alias is not a Host of the ssh config');
      added = await this.deps.store.addHost({ destination: { kind: 'alias', alias: target.alias }, name: target.name });
    } else {
      // the renderer's parse is never trusted: the input is parsed again
      const parsed = this.deps.parse(target.input);
      if (!parsed.ok) return { ok: false, reason: 'refused', refused: parsed.refused, refusal: parsed.reason };
      added = await this.deps.store.addHost({ destination: parsed.destination, name: target.name });
    }
    if (!added.ok) return { ok: false, reason: 'name', check: added.check };
    this.hostsChanged();
    return { ok: true, attemptId: this.connectWatched(added.host.id), hostId: added.host.id };
  }

  // A distro's first connect records it under the name; a distro with a record connects as that host. Only a distro wsl.exe
  // lists now is taken.
  private async startDistro(distro: string, name: string): Promise<ConnectStartResult> {
    if (!(await this.refreshDistros()).some((listed) => listed.distro === distro)) throw new Error('wsl.exe lists no such distro');
    const existing = this.deps.store.wslHost(distro);
    if (existing) return { ok: true, attemptId: this.connectWatched(existing.id), hostId: existing.id };
    const added = await this.deps.store.addWslHost(distro, name);
    if (!added.ok) return { ok: false, reason: 'name', check: added.check };
    this.hostsChanged();
    return { ok: true, attemptId: this.connectWatched(added.host.id), hostId: added.host.id };
  }

  /**
   * A distro's host, recorded under its distro name (made unique) on its first connect: the same record the Connect dialog
   * makes, for Reopen in WSL. Only a distro wsl.exe lists now is taken, found regardless of case as Windows resolves a
   * \\wsl.localhost name, and recorded under the list's spelling.
   */
  async distroHost(name: string): Promise<HostRecord | undefined> {
    const listed = await this.refreshDistros();
    const distro = (listed.find((each) => each.distro === name) ?? listed.find((each) => each.distro.toLowerCase() === name.toLowerCase()))?.distro;
    if (distro === undefined) return undefined;
    const existing = this.deps.store.wslHost(distro);
    if (existing) return existing;
    const added = await this.deps.store.addWslHost(distro, this.deps.store.uniqueName(distro));
    if (!added.ok) throw new Error(`The distro ${distro} could not be named: ${added.check.ok ? '' : added.check.reason}`);
    this.hostsChanged();
    return added.host;
  }

  answer(attemptId: string, promptId: string, answer: string | null, remember: boolean): void {
    this.deps.connections.answer(attemptId, promptId, answer, remember);
  }

  // A Cancel while the attached host's old key lines go lets the connect finish when chats or projects of the host are open
  // again, since cancelling the attempt would end their connection.
  cancel(attemptId: string): void {
    const waiting = [...this.attachWaits.keys()].find((hostId) => this.deps.connections.attempt(hostId)?.attemptId === attemptId);
    if (waiting !== undefined && this.deps.hasOpenViews(this.authorityOf(waiting))) this.attachWaits.get(waiting)!();
    else this.deps.connections.cancel(attemptId);
  }

  /**
   * A remote core's file or folder picker: the Connect dialog's folder browser alone, over the authority's workspace and
   * confined to its projects and their live chat worktrees through links (throughLinks), as Files is. Resolves the picked path
   * as Files names it, through any link on it, once the host confined it again, or undefined on cancel or for a path no root
   * holds.
   */
  async pick(authority: string, mode: 'file' | 'folder', options: PickOptions): Promise<string | undefined> {
    const overlay = this.deps.overlay();
    if (!overlay) throw new Error('No window shows the folder browser');
    const roots = this.deps.pickRoots(authority);
    const workspace = this.deps.workspace(authority);
    if (roots.length === 0 || !workspace) {
      this.deps.log(`[remote] no picker for ${authority}: ${workspace ? 'it has no project' : 'it is not connected'}`);
      return undefined;
    }
    const hostId = this.deps.store.hostIdOf(authority) ?? authority;
    const start = await this.startOf(authority, workspace, roots, options.defaultPath);
    const pick: OpenPick = { hostId, authority, mode, roots, start, extensions: mode === 'file' ? options.extensions : undefined };
    const title = shownLabel(options.title);
    const buttonLabel = shownLabel(options.buttonLabel);
    const request = parseConnectRequest({
      kind: 'connect',
      hostId,
      hosts: [],
      distros: [],
      sshConfigAliases: [],
      pick: {
        mode,
        hostName: this.deps.hostName(authority),
        roots: roots.slice(0, MAX_OVERLAY_ITEMS).map((root) => root.fsPath),
        ...(title !== undefined ? { title } : {}),
        ...(buttonLabel !== undefined ? { buttonLabel } : {}),
      },
    });
    if (!request) throw new Error('The picker exceeds the overlay bounds');
    this.picking = pick;
    // the picker replaces an open Connect dialog, whose pushes and folder opening go with it
    this.dialog = undefined;
    try {
      const answer = await overlay.request(request);
      return answer.kind === 'connect' ? await this.picked(pick, answer.path) : undefined;
    } finally {
      if (this.picking === pick) this.picking = undefined;
      this.dropUnshownRuns();
    }
  }

  /**
   * Locate's folder picker on a connected host: the Connect dialog's folder browser alone, over the whole host, opening at
   * `start`. Resolves the picked folder once the host says it is a directory, or undefined on cancel.
   */
  async pickAnywhere(authority: string, options: { readonly title: string; readonly start: string; readonly buttonLabel?: string }): Promise<string | undefined> {
    const overlay = this.deps.overlay();
    if (!overlay) throw new Error('No window shows the folder browser');
    const hostId = this.deps.store.hostIdOf(authority) ?? authority;
    const title = shownLabel(options.title);
    const buttonLabel = shownLabel(options.buttonLabel);
    const request = parseConnectRequest({
      kind: 'connect',
      hostId,
      hosts: [],
      distros: [],
      sshConfigAliases: [],
      pick: {
        mode: 'folder',
        hostName: this.deps.hostName(authority),
        roots: [options.start],
        ...(title !== undefined ? { title } : {}),
        ...(buttonLabel !== undefined ? { buttonLabel } : {}),
      },
    });
    if (!request) throw new Error('The picker exceeds the overlay bounds');
    const pick = { hostId, authority, start: options.start };
    this.picking = undefined;
    this.pickingAnywhere = pick;
    this.dialog = undefined;
    try {
      const answer = await overlay.request(request);
      if (answer.kind !== 'connect') return undefined;
      const workspace = this.deps.workspace(authority);
      const os = this.deps.connection(authority)?.facts.os;
      if (!workspace || os === undefined) {
        this.deps.log(`[remote] refused the picked path: ${authority} is not connected`);
        return undefined;
      }
      if (!pathFor({ os }).isAbsolute(answer.path)) {
        this.deps.log(`[remote] refused the picked path: not an absolute path on ${authority}`);
        return undefined;
      }
      if (!(await workspace.files.isDirectory(answer.path))) {
        this.deps.log(`[remote] refused the picked path: not a folder on ${authority}`);
        return undefined;
      }
      return answer.path;
    } finally {
      if (this.pickingAnywhere === pick) this.pickingAnywhere = undefined;
      this.dropUnshownRuns();
    }
  }

  async browse(hostId: string, folder: string | undefined): Promise<RemoteBrowseResult> {
    const pick = this.picking;
    if (pick?.hostId === hostId) return this.browsePick(pick, folder);
    const anywhere = this.pickingAnywhere?.hostId === hostId ? this.pickingAnywhere : undefined;
    if (!anywhere) this.record(hostId);
    const authority = anywhere?.authority ?? this.authorityOf(hostId);
    const connection = this.deps.connection(authority);
    const workspace = this.deps.workspace(authority);
    if (!connection || !workspace) return { ok: false, error: 'notConnected' };
    const { os, homedir } = connection.facts;
    const flavor = pathFor({ os });
    const target = folder ?? anywhere?.start ?? homedir;
    if (!flavor.isAbsolute(target)) return { ok: false, error: 'missing' };
    const listed = await workspace.files.browse(target);
    if (!listed.ok) {
      const privacy = os === 'darwin' && listed.reason === 'failed' ? macPrivacyFolder(homedir, target) : undefined;
      return privacy !== undefined ? { ok: false, error: 'eperm-privacy', folder: privacy } : { ok: false, error: listed.reason };
    }
    // Locate's picker answers its path; only the Connect dialog's pick selects a folder that is a project already
    const projects = new Map(anywhere ? [] : this.deps.projects(hostId).map((project) => [project.folderKey, project.key]));
    const parent = flavor.dirname(listed.path);
    return {
      ok: true,
      path: listed.path,
      ...(parent !== listed.path ? { parent } : {}),
      home: homedir,
      separator: flavor.sep === '\\' ? '\\' : '/',
      folders: [...listed.folders].sort((a, b) => a.localeCompare(b)).map((name) => {
        const projectKey = projects.get(folderKeyOn(os, flavor.join(listed.path, name)));
        return { name, ...(projectKey !== undefined ? { projectKey } : {}) };
      }),
    };
  }

  async pickFolder(hostId: string, folder: string): Promise<{ readonly projectKey: string }> {
    if (this.picking || this.pickingAnywhere) throw new Error('A picker adds no project');
    this.record(hostId);
    const projectKey = await this.deps.addProject(hostId, folder);
    await this.deps.store.touchHost(hostId, folder);
    return { projectKey };
  }

  async runs(hostId: string): Promise<readonly HostRun[]> {
    return (await this.listRuns(hostId)).map(({ row }) => row);
  }

  // hostPid: the terminal host that does not answer; the renderer never gets it
  private async listRuns(hostId: string): Promise<ReadonlyArray<{ readonly row: HostRun; readonly hostPid?: number }>> {
    this.record(hostId);
    const authorityKey = this.authorityOf(hostId);
    const connection = this.deps.connection(authorityKey);
    if (!connection) return [];
    const [{ runs }, live] = await Promise.all([connection.control.request('listRuns', {}), connection.workspace.request('terminals.list', {})]);
    const projects = new Map(this.deps.projects(hostId).map((project) => [project.folderKey, project.key]));
    const { terminals } = this.deps;
    return runs.filter((run) => run.kind === 'terminal').map((run) => {
      const projectKey = run.projectKey === '' ? undefined : projects.get(run.projectKey);
      const listed = live.find((terminal) => terminal.id === run.id);
      const hostPid = listed?.notRespondingHost;
      const row: HostRun = {
        id: run.id,
        title: run.title,
        state: run.state,
        ...(projectKey !== undefined ? { projectKey } : {}),
        canOpen: listed !== undefined && terminals.canOpen(authorityKey, listed),
        ...(hostPid !== undefined ? { notResponding: true } : {}),
      };
      return hostPid !== undefined ? { row, hostPid } : { row };
    });
  }

  /**
   * End terminal host: after the user confirms the titles of the Running rows it ends, the daemon ends each terminal host
   * those rows name; it refuses a host that answers it. Resolves whether it ended any.
   */
  async endTerminalHost(hostId: string): Promise<boolean> {
    const record = this.record(hostId);
    const connection = this.deps.connection(this.authorityOf(hostId));
    if (!connection) throw new Error(`${record.name} is not connected`);
    if (!connection.features.includes(NOT_RESPONDING_FEATURE)) throw new Error(`The Damocles server on ${record.name} cannot end a terminal host`);
    const ending = (await this.listRuns(hostId)).filter((listed) => listed.hostPid !== undefined);
    if (ending.length === 0 || !(await this.deps.confirmEndTerminalHost(hostId, ending.map(({ row }) => row.title)))) return false;
    const pids = [...new Set(ending.flatMap((listed) => listed.hostPid ?? []))];
    const answers = await Promise.all(pids.map((hostPid) => connection.workspace.request('terminals.endHost', { hostPid })));
    for (const [index, { ended }] of answers.entries()) this.deps.log(`[remote] ${hostId}: End terminal host ${pids[index]}: ${ended ? 'ended' : 'refused, the host answers again or is gone'}`);
    return answers.some(({ ended }) => ended);
  }

  async openRun(hostId: string, runId: string): Promise<void> {
    this.record(hostId);
    await this.deps.terminals.open(this.authorityOf(hostId), runId);
  }

  async killRun(hostId: string, runId: string): Promise<void> {
    const record = this.record(hostId);
    const connection = this.deps.connection(this.authorityOf(hostId));
    if (!connection) throw new Error(`${record.name} is not connected`);
    // the daemon's terminal hub ends it and tells every viewer, this window's tab included
    connection.workspace.emit('terminals.post', { request: { type: 'kill', id: runId } });
    // the terminal's host ends it and the daemon unlists it after, so a list read right after the post would still name it
    for (let attempt = 0; attempt < KILL_RUN_CHECKS; attempt += 1) {
      const { runs } = await connection.control.request('listRuns', {});
      if (!runs.some((run) => run.id === runId)) break;
      await new Promise((resolve) => setTimeout(resolve, KILL_RUN_CHECK_MS));
    }
    this.hostChanged(hostId);
  }

  /** Opens the host's logs as editor tabs. An ended batch's dialog closes for them itself, so the Connect dialog under it goes too. */
  async showLog(hostId: string): Promise<void> {
    this.record(hostId);
    await this.deps.showLogs(hostId);
    const batch = this.batch;
    if (batch?.phase === 'ended' && !batch.hostIds.some((id) => this.replacements.get(id)?.running) && this.deps.overlay()?.isOpen('replaceKeys')) this.dialog?.withdraw.abort();
  }

  async updateAction(hostId: string, action: HostUpdateAction): Promise<void> {
    this.record(hostId);
    await this.deps.updateAction(hostId, action);
  }

  /** Allow background work: the daemon enables linger for its own user, and the card's notice goes once it did. */
  async allowBackground(hostId: string): Promise<LingerResult> {
    this.record(hostId);
    const connection = this.deps.connection(this.authorityOf(hostId));
    if (!connection) throw new Error(`${this.deps.hostName(this.authorityOf(hostId))} is not connected`);
    if (!connection.features.includes(LINGER_FEATURE)) return { result: 'failed', code: 'unsupported' };
    const result = await connection.control.request('linger', {});
    if (result.result === 'enabled' || result.result === 'alreadyEnabled') this.deps.connections.dropNotice(hostId, 'noLinger');
    // only linger this call turned on, so Remove Damocles server never offers to undo an admin's
    if (result.result === 'enabled') await this.deps.store.recordLingerEnabled(hostId);
    this.deps.log(`[remote] ${hostId}: Allow background work ${result.result}`);
    return result;
  }

  async setInstallFolder(hostId: string, folder: string | null): Promise<InstallFolderResult> {
    this.record(hostId);
    if (folder !== null && !this.deps.validInstallFolder(folder)) return { ok: false, reason: 'invalid' };
    await this.deps.store.setInstallFolder(hostId, folder);
    this.hostsChanged();
    return { ok: true };
  }

  async copyHostKeyCommand(hostId: string): Promise<void> {
    this.record(hostId);
    const failure = this.deps.connections.failure(hostId);
    const command = failure?.params['command'];
    if (failure?.code !== 'hostKeyChanged' || !isHostSpec(failure.params['host']) || typeof command !== 'string') throw new Error('The host has no changed host key to remove');
    this.deps.writeClipboard(command);
  }

  // A path inside one of the picker's roots, the deepest holding it as written, so a path through a link keeps its link as
  // Files names it (the host's throughLinks confinement judges it); else by the host's canonical path, for another spelling of
  // a root; undefined outside them all.
  private async locate(authority: string, roots: readonly Project[], target: string): Promise<Located | undefined> {
    const connection = this.deps.connection(authority);
    const workspace = this.deps.workspace(authority);
    if (!connection || !workspace) return undefined;
    const { os } = connection.facts;
    if (!isAbsoluteOn({ os }, target)) return undefined;
    const flavor = pathFor({ os });
    let written: Located | undefined;
    for (const root of roots) {
      // win32's relative ignores case as folderKeyOn does, and keeps the target's own spelling
      const relative = flavor.relative(root.fsPath, target);
      if (relative === '..' || relative.startsWith(`..${flavor.sep}`) || flavor.isAbsolute(relative)) continue;
      if (written && written.project.fsPath.length >= root.fsPath.length) continue;
      const below = relative.split(flavor.sep).join('/');
      if (below === '' || isRelativeFilePath(below)) written = { project: root, relativePath: below };
    }
    if (written) return written;
    const found = await workspace.files.projectOfPath(roots, target);
    return found && { project: found.project, relativePath: found.relativePath };
  }

  // The folder a picker opens at: defaultPath's folder (a file's own folder) when a root holds it, else the first root.
  private async startOf(authority: string, workspace: ProjectWorkspace, roots: readonly Project[], defaultPath: string | undefined): Promise<Located> {
    const first: Located = { project: roots[0]!, relativePath: '' };
    const located = defaultPath === undefined ? undefined : await this.locate(authority, roots, defaultPath);
    if (!located) return first;
    const confined = await workspace.files.confineExisting(located.project, located.relativePath, 'throughLinks');
    if (!confined.ok) return first;
    if (await workspace.files.isDirectory(confined.path)) return located;
    const slash = located.relativePath.lastIndexOf('/');
    return { project: located.project, relativePath: slash < 0 ? '' : located.relativePath.slice(0, slash) };
  }

  // A picker's listing: only inside its roots, read through the host's own confinement; files only in file mode.
  private async browsePick(pick: OpenPick, folder: string | undefined): Promise<RemoteBrowseResult> {
    const connection = this.deps.connection(pick.authority);
    const workspace = this.deps.workspace(pick.authority);
    if (!connection || !workspace) return { ok: false, error: 'notConnected' };
    const located = folder === undefined ? pick.start : await this.locate(pick.authority, pick.roots, folder);
    if (!located) return { ok: false, error: 'outside' };
    const listed = await workspace.tree.list(located.project, located.relativePath, []);
    if (!listed.ok) return listed.refusal !== undefined ? { ok: false, error: 'outside', refusal: listed.refusal } : { ok: false, error: listed.reason };
    const flavor = pathFor({ os: connection.facts.os });
    const root = located.project.fsPath;
    const at = pathThrough(connection.facts.os, located);
    const names = (kind: 'file' | 'dir'): string[] => listed.entries.filter((entry) => entry.kind === kind).map((entry) => entry.name).sort((a, b) => a.localeCompare(b));
    return {
      ok: true,
      path: at,
      ...(located.relativePath !== '' ? { parent: flavor.dirname(at) } : {}),
      home: root,
      root,
      separator: flavor.sep === '\\' ? '\\' : '/',
      folders: names('dir').map((name) => ({ name })),
      ...(pick.mode === 'file' ? { files: names('file').filter((name) => pickable(name, pick.extensions)) } : {}),
    };
  }

  // The picked path, confined again on the host and of the picker's kind; anything else is refused.
  // Answered through any link on it, as Files names the file, so a remote core finds it in its project.
  private async picked(pick: OpenPick, target: string): Promise<string | undefined> {
    const workspace = this.deps.workspace(pick.authority);
    const os = this.deps.connection(pick.authority)?.facts.os;
    const located = await this.locate(pick.authority, pick.roots, target);
    const confined = located && workspace ? await workspace.files.confineExisting(located.project, located.relativePath, 'throughLinks') : undefined;
    // the name the listing filtered by, never the whole path, whose folders may hold a dot
    const fits = pick.mode === 'folder' || pickable(located?.relativePath.split('/').at(-1) ?? '', pick.extensions);
    if (!workspace || os === undefined || !located || !confined?.ok || !fits || (await workspace.files.isDirectory(confined.path)) !== (pick.mode === 'folder')) {
      this.deps.log(`[remote] refused the picked path: not a ${pick.mode} inside the projects of ${pick.authority}`);
      return undefined;
    }
    return pathThrough(os, located);
  }

  private connectWatched(hostId: string): string {
    const attemptId = this.deps.connections.connect(hostId, this.watching !== undefined, { user: true });
    this.watching?.add(hostId);
    const dialog = this.dialog;
    if (!dialog) return attemptId;
    dialog.host = hostId;
    dialog.attemptId = attemptId;
    // connect told the attempt before the dialog was bound to it; the dialog reads this step when the start answers
    const overlay = this.deps.overlay();
    if (overlay?.isOpen('connect')) this.sendStep(overlay, dialog, hostId);
    return attemptId;
  }

  private record(hostId: string): HostRecord {
    const record = this.deps.store.host(hostId);
    if (!record) throw new Error(`No saved host ${hostId}`);
    return record;
  }

  // the handshake's skew, only once it passes the warning bound
  private skew(hostId: string): number | undefined {
    const skew = this.deps.connection(this.authorityOf(hostId))?.skewMs;
    return skew !== undefined && Math.abs(skew) > CLOCK_SKEW_WARN_MS ? Math.round(skew) : undefined;
  }

  private card(record: HostRecord): HostCardInfo {
    const os = hostOs(record);
    const skew = this.skew(record.id);
    const connection = this.connectionOf(record.id);
    const failure = this.standingFailure(record.id);
    const authority = this.authorityOf(record.id);
    const connectionNotices = [this.deps.watchLimit(authority), this.deps.sharedHome(authority), this.deps.serverInUse(authority)].filter((notice) => notice !== undefined);
    const ssh = record.kind === 'ssh' ? record : undefined;
    const listed = record.kind === 'wsl' ? this.distros.find((distro) => distro.distro === record.distro) : undefined;
    const notRespondingTerminals = this.deps.terminals.notResponding(authority).slice(0, MAX_OVERLAY_ITEMS);
    return {
      hostId: record.id,
      kind: record.kind,
      ...(listed ? { wsl: { distro: listed.distro, version: listed.version, state: listed.state, isDefault: listed.isDefault } } : {}),
      ...(record.kind === 'container' ? { container: this.containerInfo(record) } : {}),
      name: record.name,
      ...(record.color !== undefined ? { color: record.color } : {}),
      destinationLabel: labelOf(record),
      ...(os !== undefined ? { os } : {}),
      connection,
      signInNeeded: this.deps.connections.signInNeeded(record.id),
      ...(record.lastUsed !== undefined ? { lastUsed: record.lastUsed } : {}),
      recentFolders: record.recentFolders,
      projectFolders: this.deps.projects(record.id).map((project) => project.fsPath),
      notices: [...this.ownNotices(record), ...this.deps.connections.notices(record.id), ...connectionNotices],
      ...(failure ? { failure } : {}),
      ...this.removed(record.id),
      ...(skew !== undefined ? { clockSkewMs: skew } : {}),
      ...(record.settings.installFolder !== undefined ? { installFolder: record.settings.installFolder } : {}),
      ...this.quality(record.id),
      ...this.update(record.id),
      ...(this.deps.canCheckForUpdates() ? { canCheckForUpdates: true as const } : {}),
      ...this.devices(record.id),
      ...(notRespondingTerminals.length > 0 ? { notRespondingTerminals } : {}),
      ...(record.settings.defaultPermissionMode !== undefined ? { defaultPermissionMode: record.settings.defaultPermissionMode } : {}),
      allowBypass: record.settings.allowBypass === true,
      ...(canForwardAgent(record) ? { agentForwarding: forwardsAgent(record) } : {}),
      passwordless: signsInWithKey(ssh),
      keyInstalledByDamocles: namesKeyLine(ssh),
      lingerEnabledByDamocles: ssh?.lingerEnabledByDamocles === true,
    };
  }

  // the devices attached to the host's daemon while connected, this one first, within the card's bounds
  private devices(hostId: string): { devices?: HostDevice[] } {
    const attached = this.deps.connection(this.authorityOf(hostId))?.devices() ?? [];
    if (attached.length === 0) return {};
    const ordered = [...attached.filter((device) => device.self), ...attached.filter((device) => !device.self)];
    return { devices: ordered.slice(0, MAX_HOST_DEVICES).map((device) => ({ deviceName: [...device.deviceName].slice(0, MAX_DEVICE_NAME_LENGTH).join(''), self: device.self })) };
  }

  // Remove Damocles server ran on the host while it is not connected; the device name is as long as the card's device names
  private removed(hostId: string): { removed?: HostRemoved } {
    const removed = this.connectionOf(hostId) === 'connected' ? undefined : this.deps.connections.removed(hostId);
    if (removed === undefined) return {};
    return { removed: removed.by === undefined ? {} : { by: [...removed.by].slice(0, MAX_DEVICE_NAME_LENGTH).join('') } };
  }

  private update(hostId: string): { update?: HostUpdate } {
    const update = this.deps.update(this.authorityOf(hostId));
    return update !== undefined ? { update } : {};
  }

  // the reconnect phase and latency a host's dot, banner and card show
  private quality(hostId: string): { reconnect?: HostReconnect; latency?: HostLatency } {
    const authority = this.authorityOf(hostId);
    const reconnect = this.unattached(authority) ? undefined : this.deps.reconnect(authority);
    const latency = this.deps.latency(authority);
    return { ...(reconnect ? { reconnect } : {}), ...(latency ? { latency } : {}) };
  }
}

/** A host card's and Settings' destination: the ssh alias or address, the distro's name, or a container's engine and image. */
function labelOf(record: HostRecord): string {
  if (record.kind === 'container') return record.image !== undefined ? `${record.engine} · ${record.image}` : (record.containerName ?? record.configPath ?? record.engine);
  return record.kind === 'wsl' ? record.distro : destinationLabel(record.destination);
}

/**
 * What ssh is given for a saved host: its alias, or its address as the parser's rules take it now. A saved part those rules
 * refuse fails with destinationRefused before ssh starts, since leaving it out would change who or where ssh connects; only
 * an option Damocles sets itself is left out, with a log line.
 */
export function sshDestination(destination: SshHostDestination, log: (line: string) => void): SshDestination {
  if (destination.kind === 'alias') {
    if (!isSafeAlias(destination.alias)) throw new SshConnectError('destinationRefused', { setting: 'alias' }, '');
    return destination;
  }
  const checked = checkSavedAddress(destination);
  if (!checked.ok) throw new SshConnectError('destinationRefused', { setting: checked.setting }, '');
  if (checked.dropped.length > 0) log(`[remote] leaving out saved ssh options Damocles sets itself: ${checked.dropped.join(', ')}`);
  return checked.destination;
}

/** The project key of a folder of a host, computed from the target's folder key. */
export function sshProjectKey(hostId: string, folderKey: string): string {
  return projectKeyOf({ kind: 'ssh', hostId }, folderKey);
}
