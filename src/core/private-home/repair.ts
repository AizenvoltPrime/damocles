// Make private and start fresh's stage for a ~/.damocles another account could change (D17): its text with the secret-holding
// entries and the install folders as quoted literals, and its outcome from the status lines it printed. A remote host runs it
// as stage 0 runs stage 1; this computer runs the same text.
import { psQuote, shellQuote } from './quote';
import { validateInstallFolder } from './install-folder';
import { addSecret, exposedOf, folderReasonOf, hasOnly, isRecord, recordOf, secretsParameter, shown, withParameters, type FolderReason } from './privatize';
import REPAIR_POSIX from './repair-posix.sh';
import REPAIR_WINDOWS from './repair-windows.ps1';
import { damoclesSecretEntries, type SecretEntry } from '../damocles-secrets';
import type { ExposedSecret } from '../../shared/exposed-secrets';

export interface RepairParameters {
  readonly secrets: readonly SecretEntry[];
  // the host's configured install folder and the one before it, whose <folder>/<user> lose their server versions; the default
  // ~/.damocles/server moves with the folder
  readonly installFolder?: string;
  readonly previousInstallFolder?: string;
}

export interface PosixRepairParameters extends RepairParameters {
  // the folder ~/.damocles leads to, when only this machine mounts it (a devcontainer's data volume): a record of another host
  // name in it is of a container that is gone, never of a live machine
  readonly unsharedFolder?: string;
}

function folderParameter(folder: string | undefined): string {
  if (folder !== undefined && !validateInstallFolder(folder).ok) throw new RangeError('an install folder that is not an absolute path on one line');
  return folder ?? '';
}

export function buildPosixRepair(params: PosixRepairParameters, template: string = REPAIR_POSIX): string {
  return withParameters(template, [
    `D_SECRETS=${shellQuote(secretsParameter(params.secrets))}`,
    `D_INSTALL_FOLDER=${shellQuote(folderParameter(params.installFolder))}`,
    `D_PREVIOUS_FOLDER=${shellQuote(folderParameter(params.previousInstallFolder))}`,
    `D_UNSHARED_FOLDER=${shellQuote(folderParameter(params.unsharedFolder))}`,
  ].join('\n'));
}

export function buildWindowsRepair(params: RepairParameters, template: string = REPAIR_WINDOWS): string {
  return withParameters(template, [
    `$D_SECRETS = ${psQuote(secretsParameter(params.secrets))}`,
    `$D_INSTALL_FOLDER = ${psQuote(folderParameter(params.installFolder))}`,
    `$D_PREVIOUS_FOLDER = ${psQuote(folderParameter(params.previousInstallFolder))}`,
  ].join('\n'));
}

export type RepairStep = 'stop' | 'private' | 'quarantine';
const STEPS: readonly RepairStep[] = ['stop', 'private', 'quarantine'];

// The first entry another account could read or change, and who, as the classification found it before the repair changed
// anything.
export interface RepairEvidence {
  readonly entry: string;
  readonly access: 'read' | 'change';
  readonly whoKind: 'user' | 'group' | 'everyone';
  readonly whoName: string;
  readonly acl: 0 | 1;
}

// Why a git worktree of the old folder was left for the user's review (D25); each is locked in every record of the user's that
// names it. changed: its .git file names another record; its record names the new place. foreign: a link leads there, or it, a
// folder above it up to ~/.damocles, an entry in it or its .git is another account's or one another account may change, so its
// record keeps the old place. ambiguous: more than one record of the user's names it; each names the new place. failed: the
// stage ended before it pointed the record at the new place. unlocked: only a record another account owns names it, which the
// stage never writes. gone: no record names it.
const WORKTREE_REVIEW_CAUSES = ['changed', 'foreign', 'ambiguous', 'failed', 'unlocked', 'gone'] as const;
export type WorktreeReviewCause = (typeof WORKTREE_REVIEW_CAUSES)[number];

// A git worktree that moved with the folder. project: where git runs for it, the repository's folder, or its git dir when that
// is bare or separate; record: git's record of it there; both absent without a record. branch: absent when detached or without a
// record.
interface MovedWorktree {
  readonly from: string;
  readonly to: string;
  readonly project?: string;
  readonly record?: string;
  readonly branch?: string;
}
export type RepairWorktree = MovedWorktree & ({ readonly state: 'reconnected' } | { readonly state: 'review'; readonly cause: WorktreeReviewCause });

// One status line: a step starting; the proved pids sent TERM (stopping) or KILL (killed); the quarantine's planned path; the
// evidence; a secret-holding entry left in the old folder; a git worktree about to move, with the cause it stays for review
// with, failed until a reconnected line names its new path; how many more worktrees move unnamed; the folder
// moved; a server version folder deleted; the repair done (quarantined); no ~/.damocles to repair; a folder that is private and
// unmarked with nothing in it another account could change or, on Windows, read, as another repair that finished first leaves it
// (already); another account may hold a handle that changes the permissions of the top or server (heldOpen, Windows); or a
// failure. printed: a worktree's new path as the stage wrote it, by which its reconnected line names it.
export type RepairLine =
  | { readonly kind: 'step'; readonly step: RepairStep }
  | { readonly kind: 'stopping' | 'killed'; readonly pids: string }
  | { readonly kind: 'quarantine' | 'deleted' | 'quarantined'; readonly path: string }
  | { readonly kind: 'reconnected'; readonly path: string; readonly printed: string }
  | { readonly kind: 'evidence'; readonly evidence: RepairEvidence }
  | { readonly kind: 'left'; readonly secret: ExposedSecret }
  | { readonly kind: 'worktree'; readonly worktree: MovedWorktree; readonly cause: WorktreeReviewCause; readonly printed: string }
  | { readonly kind: 'moreWorktrees'; readonly count: number }
  | { readonly kind: 'absent' | 'already' | 'moved' | 'heldOpen' }
  | { readonly kind: 'fail'; readonly code: string; readonly params: unknown };

// stillRunning {pids, os}: proved processes outlived KILL, os naming the command that ends them; notMadePrivate {folder,
// reason, cause}; otherMachines {hosts}: other machines' live records, space-separated; daemonRunning: this machine's daemon
// lock is held; installInProgress: a stage holds an install lock; quarantineFailed {folder, quarantine, reason, cause}: the move
// failed; deleteFailed {quarantine, installFolder}: server versions stay in that <folder>/<user> after the move; stageFailed
// {code}: runKey or userName from the stage, protocol, killed, or exit with {exitCode}.
export type RepairFailure =
  | { readonly code: 'stillRunning'; readonly params: { readonly pids: string; readonly os: 'posix' | 'win32' } }
  | { readonly code: 'notMadePrivate'; readonly params: FolderReason }
  | { readonly code: 'otherMachines'; readonly params: { readonly hosts: string } }
  | { readonly code: 'daemonRunning' | 'installInProgress'; readonly params: Record<string, never> }
  | { readonly code: 'quarantineFailed'; readonly params: FolderReason & { readonly quarantine: string } }
  | { readonly code: 'deleteFailed'; readonly params: { readonly quarantine: string; readonly installFolder: string } }
  | { readonly code: 'stageFailed'; readonly params: { readonly code: 'protocol' | 'killed' | 'runKey' | 'userName' } | { readonly code: 'exit'; readonly exitCode: string } };

// The old folder once it moved: its path (for a mount point `<folder>/.damocles-quarantine-<time>-*`), the secret-holding
// entries in it, the evidence, absent when the classification failed, and the git worktrees in it, the reconnected ones first,
// absent when there are none; moreWorktrees counts those past MAX_NAMED_WORKTREES.
export interface RepairMove {
  readonly quarantine: string;
  readonly left: readonly ExposedSecret[];
  readonly evidence?: RepairEvidence;
  readonly worktrees?: readonly RepairWorktree[];
  readonly moreWorktrees?: number;
}
// A success without a quarantine found no ~/.damocles, or (already) one that needs no repair any more; a failure carries the
// move once the folder moved. heldOpen: another account may still change the permissions of the folder this stage worked on,
// which is the quarantine once it moved, never the fresh one.
export type RepairOutcome =
  | ({ readonly ok: true; readonly left: readonly ExposedSecret[]; readonly already?: true; readonly heldOpen?: true } & Partial<RepairMove>)
  | ({ readonly ok: false; readonly heldOpen?: true } & RepairFailure & Partial<RepairMove>);

// decimal pids one space apart, at most remove-server.ts's 40 a status line names
const PIDS = /^[1-9]\d{0,9}(?: [1-9]\d{0,9}){0,39}$/;
// host names one space apart, at most the 8 stage 1 reads from the marker; ? is a live record that names no host
const HOSTS = /^(?:\?|[A-Za-z0-9][A-Za-z0-9._-]{0,252})(?: (?:\?|[A-Za-z0-9][A-Za-z0-9._-]{0,252})){0,7}$/;
const STAGE_CODES = ['runKey', 'userName'] as const;
// a test pins MAX_NAMED_WORKTREES of both repair stages to it
export const MAX_NAMED_WORKTREES = 32;

const path = (value: unknown): string | undefined => {
  const text = shown(value);
  return text === undefined || text === '' ? undefined : text;
};

function evidenceOf(raw: unknown): RepairEvidence | undefined {
  if (!isRecord(raw) || !hasOnly(raw, ['entry', 'access', 'whoKind', 'whoName', 'acl'])) return undefined;
  const { access, whoKind, acl } = raw;
  const [entry, whoName] = [path(raw['entry']), shown(raw['whoName'])];
  if (entry === undefined || whoName === undefined || (access !== 'read' && access !== 'change')) return undefined;
  if ((whoKind !== 'user' && whoKind !== 'group' && whoKind !== 'everyone') || (acl !== 0 && acl !== 1)) return undefined;
  return { entry, access, whoKind, whoName, acl };
}

function worktreeOf(raw: Record<string, unknown>): Extract<RepairLine, { readonly kind: 'worktree' }> | undefined {
  if (!hasOnly(raw, ['kind', 'from', 'to', 'project', 'record', 'branch', 'cause'])) return undefined;
  const [from, to, project, record, branch] = [path(raw['from']), path(raw['to']), shown(raw['project']), shown(raw['record']), shown(raw['branch'])];
  const cause = WORKTREE_REVIEW_CAUSES.find((name) => name === raw['cause']);
  if (from === undefined || to === undefined || project === undefined || record === undefined || branch === undefined || cause === undefined) return undefined;
  if ((project === '') !== (record === '')) return undefined;
  return { kind: 'worktree', printed: String(raw['to']), worktree: { from, to, ...(project !== '' ? { project, record } : {}), ...(branch !== '' ? { branch } : {}) }, cause };
}

// Whether a path lies in the quarantine: below it, or, for a mount point's `<prefix>-*`, below a name starting with the prefix.
const inQuarantine = (at: string, quarantine: string): boolean =>
  quarantine.endsWith('-*') ? at.startsWith(quarantine.slice(0, -1)) : at.startsWith(`${quarantine}/`) || at.startsWith(`${quarantine}\\`);

/** One status line of the stage, checked; undefined for a line outside the protocol. */
export function repairLine(line: string, secrets: readonly SecretEntry[] = damoclesSecretEntries()): RepairLine | undefined {
  const message = recordOf(line);
  if (message === undefined) return undefined;
  switch (message['kind']) {
    case 'step': {
      const step = STEPS.find((name) => name === message['step']);
      return step !== undefined && hasOnly(message, ['kind', 'step']) ? { kind: 'step', step } : undefined;
    }
    case 'stopping':
    case 'killed': {
      const pids = message['pids'];
      return typeof pids === 'string' && PIDS.test(pids) && hasOnly(message, ['kind', 'pids']) ? { kind: message['kind'], pids } : undefined;
    }
    case 'worktree':
      return worktreeOf(message);
    case 'moreWorktrees': {
      const count = message['count'];
      return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 && hasOnly(message, ['kind', 'count']) ? { kind: 'moreWorktrees', count } : undefined;
    }
    case 'quarantine':
    case 'deleted':
    case 'reconnected':
    case 'quarantined': {
      const at = path(message['path']);
      if (at === undefined || !hasOnly(message, ['kind', 'path'])) return undefined;
      return message['kind'] === 'reconnected' ? { kind: 'reconnected', path: at, printed: String(message['path']) } : { kind: message['kind'], path: at };
    }
    case 'evidence': {
      const evidence = evidenceOf(message['evidence']);
      return evidence !== undefined && hasOnly(message, ['kind', 'evidence']) ? { kind: 'evidence', evidence } : undefined;
    }
    case 'left': {
      const secret = exposedOf(message, secrets);
      return secret !== undefined ? { kind: 'left', secret } : undefined;
    }
    case 'absent':
    case 'already':
    case 'moved':
    case 'heldOpen':
      return hasOnly(message, ['kind']) ? { kind: message['kind'] } : undefined;
    case 'fail':
      return typeof message['code'] === 'string' && hasOnly(message, ['kind', 'code', 'params']) ? { kind: 'fail', code: message['code'], params: message['params'] ?? {} } : undefined;
    default:
      return undefined;
  }
}

// The stage's own failure with its params checked; undefined for one outside the protocol.
function failureOf(code: string, params: unknown, os: 'posix' | 'win32', quarantine: string | undefined): RepairFailure | undefined {
  if (!isRecord(params)) return undefined;
  const only = (keys: readonly string[], optional: readonly string[] = []): boolean => hasOnly(params, [...keys, ...optional]) && keys.every((key) => key in params);
  switch (code) {
    case 'stillRunning': {
      const pids = params['pids'];
      return only(['pids']) && typeof pids === 'string' && PIDS.test(pids) ? { code, params: { pids, os } } : undefined;
    }
    case 'notMadePrivate': {
      const reason = folderReasonOf(params);
      return only(['folder', 'reason'], ['cause']) && reason !== undefined ? { code, params: reason } : undefined;
    }
    case 'otherMachines': {
      const hosts = params['hosts'];
      return only(['hosts']) && quarantine !== undefined && typeof hosts === 'string' && HOSTS.test(hosts) ? { code, params: { hosts } } : undefined;
    }
    case 'daemonRunning':
      return only([]) && quarantine !== undefined ? { code, params: {} } : undefined;
    // also before any step changed the folder, when there is none and the configured versions still go
    case 'installInProgress':
      return only([]) ? { code, params: {} } : undefined;
    case 'quarantineFailed': {
      const [at, reason] = [path(params['quarantine']), folderReasonOf(params)];
      return only(['folder', 'quarantine', 'reason'], ['cause']) && at !== undefined && at === quarantine && reason !== undefined ? { code, params: { ...reason, quarantine: at } } : undefined;
    }
    case 'deleteFailed': {
      const [at, installFolder] = [path(params['quarantine']), path(params['installFolder'])];
      return only(['quarantine', 'installFolder']) && at !== undefined && at === quarantine && installFolder !== undefined ? { code, params: { quarantine: at, installFolder } } : undefined;
    }
    case 'stageFailed': {
      const failed = STAGE_CODES.find((name) => name === params['code']);
      return only(['code']) && failed !== undefined ? { code, params: { code: failed } } : undefined;
    }
    default:
      return undefined;
  }
}

/**
 * The stage's outcome from its status lines (without their marker) and exit code: the move once it said quarantined and exited
 * 0, its own failure, or stageFailed for anything outside the protocol, its steps in order. A failure carries the move once the
 * folder moved, which the moved line tells, whatever line before it was refused: another account names entries of the folder.
 * os is the target's, for stillRunning.
 */
export function repairOutcome(lines: readonly string[], code: number | null, os: 'posix' | 'win32', secrets: readonly SecretEntry[] = damoclesSecretEntries()): RepairOutcome {
  const left: ExposedSecret[] = [];
  let evidence: RepairEvidence | undefined;
  let quarantine: string | undefined;
  let moved = false;
  let heldOpen = false;
  let steps = 0;
  let refused = false;
  const printed: string[] = [];
  const worktrees: RepairWorktree[] = [];
  let moreWorktrees: number | undefined;
  const move = (): Partial<RepairMove> => (moved && quarantine !== undefined
    ? {
        quarantine,
        left,
        ...(evidence !== undefined ? { evidence } : {}),
        ...(worktrees.length > 0 ? { worktrees: [...worktrees.filter(({ state }) => state === 'reconnected'), ...worktrees.filter(({ state }) => state === 'review')] } : {}),
        ...(moreWorktrees !== undefined ? { moreWorktrees } : {}),
      }
    : {});
  // on every outcome but already and absent: the move leaves such a handle on the quarantine
  const held = (): { readonly heldOpen?: true } => (heldOpen ? { heldOpen: true } : {});
  const stageFailed = (): RepairOutcome => {
    const params = refused ? { code: 'protocol' as const } : code === null ? { code: 'killed' as const } : { code: 'exit' as const, exitCode: String(code) };
    return { ok: false, code: 'stageFailed', params, ...held(), ...move() };
  };
  // Takes one line: the outcome it ends the run with, false for a line out of order, or true to read on.
  const take = (line: RepairLine): RepairOutcome | boolean => {
    switch (line.kind) {
      case 'step':
        if (line.step !== STEPS[steps]) return false;
        steps += 1;
        return true;
      case 'stopping':
      case 'killed':
        return steps > 0;
      case 'quarantine':
        if (steps !== 3 || quarantine !== undefined) return false;
        quarantine = line.path;
        return true;
      case 'evidence':
      case 'left':
        if (quarantine === undefined || moved) return false;
        if (line.kind === 'evidence') evidence = line.evidence;
        else addSecret(left, line.secret);
        return true;
      case 'worktree': {
        const { worktree, cause } = line;
        if (quarantine === undefined || moved || worktrees.length >= MAX_NAMED_WORKTREES || !inQuarantine(worktree.to, quarantine) || printed.includes(line.printed)) return false;
        worktrees.push({ ...worktree, state: 'review', cause });
        printed.push(line.printed);
        return true;
      }
      case 'moreWorktrees':
        if (quarantine === undefined || moved || moreWorktrees !== undefined) return false;
        moreWorktrees = line.count;
        return true;
      case 'moved':
        if (quarantine === undefined || moved) return false;
        moved = true;
        return true;
      // once, as the private step starts
      case 'heldOpen':
        if (steps !== 2 || quarantine !== undefined || heldOpen) return false;
        heldOpen = true;
        return true;
      case 'reconnected': {
        const at = printed.indexOf(line.printed);
        const worktree = worktrees[at];
        if (!moved || worktree?.state !== 'review' || worktree.cause !== 'failed') return false;
        const { from, to, project, record, branch } = worktree;
        worktrees[at] = { from, to, ...(project !== undefined ? { project } : {}), ...(record !== undefined ? { record } : {}), ...(branch !== undefined ? { branch } : {}), state: 'reconnected' };
        return true;
      }
      // the configured versions go after the move, or, with no ~/.damocles, right after the stop
      case 'deleted':
        return quarantine === undefined ? steps === 1 : moved;
      case 'quarantined':
        if (quarantine === undefined || line.path !== quarantine || !moved) return false;
        return code === 0 && !refused ? { ok: true, left, ...held(), ...move() } : stageFailed();
      case 'absent':
        if (steps !== 1) return false;
        return code === 0 && !refused ? { ok: true, left } : stageFailed();
      // what it named of the folder another repair moved is that repair's to report
      case 'already':
        if (steps === 0 || moved) return false;
        return code === 0 && !refused ? { ok: true, already: true, left: [] } : stageFailed();
      case 'fail': {
        const failure = failureOf(line.code, line.params, os, quarantine);
        if (failure === undefined || (failure.code === 'deleteFailed') !== moved) return false;
        return { ok: false, ...failure, ...held(), ...move() };
      }
    }
  };
  for (const raw of lines) {
    const line = repairLine(raw, secrets);
    const outcome = line !== undefined && take(line);
    if (typeof outcome === 'object') return outcome;
    if (!outcome) refused = true;
  }
  return stageFailed();
}
