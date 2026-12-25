// Make private for a ~/.damocles other accounts could only read (D16), and Make private and start fresh for one another
// account could change (D17): the host stops reconnecting, the repair's stage runs over the host's transport (ssh, wsl.exe or a
// container's exec) as stage 0 runs stage 1 (no daemon connection exists, since stage 1 refused), then the host connects
// again. Their parameters enter the script only as quoted literals.
import { buildPosixPrivatize, buildPosixRepair, buildWindowsPrivatize, buildWindowsRepair, carryRepair, exposedLogLine, plannedMove, privatizeOutcome, repairLine, repairLogLine, repairOutcome, toldSoFar, type RepairEvidence, type RepairHistory, type RepairStep } from '../../../core/private-home';
import { damoclesSecretEntries } from '../../../core/damocles-secrets';
import type { FolderRepairResult, FolderRepairStep, PasswordlessStepState } from '../../preload/overlay-channels';
import type { ConnectFailure } from '../../../shared/connect-failure';
import { failureOf, isCancelled } from './connections';
import type { FixedStageResult } from './fixed-stage';
import { SshConnectError } from './ssh';

export interface ConnectRepairedDeps {
  // Cancel of the whole run, which is looked at before each step; the step it comes in ends as its own attempt is cancelled
  readonly signal: AbortSignal;
  // the host's connect as the user's Connect starts it, settling with its outcome
  readonly connect: () => Promise<void>;
  readonly progress: (step: FolderRepairStep, state: PasswordlessStepState) => void;
  // the repair's lines for main's log and the host's Show log document
  readonly log: (line: string) => void;
}

export interface MakePrivateDeps extends ConnectRepairedDeps {
  readonly os: 'posix' | 'win32';
  // what the runs before this one did, with the refusal's evidence
  readonly earlier: RepairHistory;
  // the host's configured install folder, where the installed server's Node reads pi's auth.json and, for a fresh start, whose
  // server versions go
  readonly installFolder?: string;
  // the configured install folder before it, whose server versions a fresh start deletes too
  readonly previousInstallFolder?: string;
  // the host connects no more until asked, and its attempt in flight ends
  readonly disconnect: () => Promise<void>;
  // the stage over the host's transport, with ssh's prompts shown as the host's attempt, each status line also to onLine as it
  // arrives; rejects as the transport failed (SshConnectError)
  readonly runStage: (script: string, onLine?: (line: string) => void) => Promise<FixedStageResult>;
  // the folder ~/.damocles leads to while only this host mounts it (repair.ts PosixRepairParameters), which a fresh start asks
  // once the host is disconnected
  readonly unsharedFolder?: () => Promise<string | undefined>;
  // a fresh start's quarantine, as soon as the stage names it, and that it deleted a server version
  readonly quarantine?: (path: string) => void;
  readonly versionsDeleted?: () => void;
}

export interface RepairEnd {
  readonly result: FolderRepairResult;
  // what this run and the runs before it did, for the next one
  readonly history: RepairHistory;
  // the stage's work is done, so a Try again only connects
  readonly settled: boolean;
}

type Failed = Pick<Extract<FolderRepairResult, { readonly ok: false }>, 'code' | 'params' | 'failure'>;
const CANCELLED: Failed = { code: 'cancelled', params: {} };
const failedWith = (failed: Failed, history: RepairHistory, settled: boolean): RepairEnd => ({ result: { ok: false, ...failed, ...toldSoFar(history) }, history, settled });

// lines of the transport's own stderr a failed stage leaves in the repair's log, which Show log opens
const MAX_STDERR_LOG_LINES = 10;

// The failure of a stage the transport did not carry to its end, with what the transport's program wrote last.
function stageFailure(err: unknown, step: RepairStep, log: (line: string) => void): ConnectFailure {
  const failure = failureOf(err);
  log(`the stage did not end by itself in the step ${step}: ${failure.code} ${JSON.stringify(failure.params)}`);
  const tail = err instanceof SshConnectError ? err.stderrTail.split(/\r?\n/).filter((line) => line.trim() !== '').slice(-MAX_STDERR_LOG_LINES) : [];
  for (const line of tail) log(line);
  return failure;
}

// A stage's status lines and exit, or the lines that arrived until the transport failed or Cancel ended it (stopped).
async function stageEnd(deps: MakePrivateDeps, script: string, step: () => RepairStep, onLine?: (line: string) => void): Promise<FixedStageResult & { readonly stopped?: Failed }> {
  const lines: string[] = [];
  const cancelled = (): FixedStageResult & { readonly stopped: Failed } => {
    deps.log(`cancelled during the step ${step()}`);
    return { lines, code: null, stopped: CANCELLED };
  };
  if (deps.signal.aborted) return cancelled();
  try {
    return await deps.runStage(script, (line) => {
      lines.push(line);
      onLine?.(line);
    });
  } catch (err) {
    if (deps.signal.aborted || isCancelled(err)) return cancelled();
    return { lines, code: null, stopped: { code: 'connectFailed', params: {}, failure: stageFailure(err, step(), deps.log) } };
  }
}

const evidenceIn = ({ entry, access, whoKind, whoName, acl }: RepairEvidence): RepairHistory => ({ evidence: { entry, access, whoKind, whoName, acl } });

/** What a refusal shows another account could change, as a repair's evidence; probe-parse.ts passes only the stage's own values. */
export const refusalEvidence = (refusal: ConnectFailure | undefined): RepairHistory =>
  (refusal?.code === 'folderNotPrivate' && refusal.params['exposure'] === 'write' ? evidenceIn(refusal.params as unknown as RepairEvidence) : {});

/** The connect after a stage that did its work, which is all a Try again after it runs. */
export async function connectRepaired(deps: ConnectRepairedDeps, history: RepairHistory, connected = 'connected'): Promise<RepairEnd> {
  if (deps.signal.aborted) {
    deps.progress('connect', 'failed');
    deps.log('cancelled before the connect');
    return failedWith(CANCELLED, history, true);
  }
  deps.progress('connect', 'running');
  try {
    await deps.connect();
  } catch (err) {
    deps.progress('connect', 'failed');
    const failure = failureOf(err);
    deps.log(`the connect after the repair failed: ${failure.code}`);
    return failedWith(deps.signal.aborted || isCancelled(err) ? CANCELLED : { code: 'connectFailed', params: {}, failure }, history, true);
  }
  deps.progress('connect', 'done');
  deps.log(connected);
  return { result: { ok: true, exposed: [], ...(history.already ? { already: true } : {}), ...toldSoFar(history) }, history, settled: true };
}

/** The read repair, step by step: Make {folder} private, Replace exposed sign-ins and keys, Connect. */
export async function makePrivateRead(deps: MakePrivateDeps): Promise<RepairEnd> {
  deps.progress('private', 'running');
  await deps.disconnect();
  const { earlier } = deps;
  const params = { secrets: damoclesSecretEntries() };
  const { lines, code, stopped } = await stageEnd(deps, deps.os === 'win32' ? buildWindowsPrivatize(params) : buildPosixPrivatize({ ...params, ...(deps.installFolder !== undefined ? { installFolder: deps.installFolder } : {}) }), () => 'private');
  // of a stage that was cut off, what the lines before it told: an entry already deleted stays named
  const outcome = privatizeOutcome(lines, code, params.secrets);
  for (const item of outcome.exposed ?? []) deps.log(exposedLogLine(item));
  if (!outcome.ok) for (const item of outcome.kept ?? []) deps.log(exposedLogLine(item, true));
  const changeable = !outcome.ok && outcome.code === 'needsFullRepair' ? outcome.params : undefined;
  const history = carryRepair(earlier, { ...outcome, ...(changeable !== undefined ? evidenceIn(changeable) : {}) });
  const failed = stopped ?? (outcome.ok ? undefined : { code: outcome.code, params: outcome.params });
  if (failed !== undefined) {
    deps.progress('private', 'failed');
    if (changeable !== undefined) deps.log(`another account can change the folder: ${changeable.entry} (${changeable.access} by ${changeable.whoKind} ${changeable.whoName}${changeable.acl === 1 ? ', ACL' : ''}); nothing was changed`);
    else if (stopped === undefined) deps.log(`the stage failed: ${failed.code} ${JSON.stringify(failed.params)}`);
    return failedWith(failed, history, false);
  }
  deps.progress('private', 'done');
  if ((outcome.exposed ?? []).length === 0) deps.log('no sign-in or key was readable by other accounts');
  deps.progress('replace', 'done');
  return connectRepaired(deps, history);
}

/**
 * The write repair, step by step as the stage's lines stream: Stop Damocles, Make {folder} private, Move the old folder aside,
 * then Connect and install a checked copy as a connect the user started.
 */
export async function makePrivateWrite(deps: MakePrivateDeps): Promise<RepairEnd> {
  let current: RepairStep = 'stop';
  deps.progress(current, 'running');
  await deps.disconnect();
  const params = {
    secrets: damoclesSecretEntries(),
    ...(deps.installFolder !== undefined ? { installFolder: deps.installFolder } : {}),
    ...(deps.previousInstallFolder !== undefined ? { previousInstallFolder: deps.previousInstallFolder } : {}),
  };
  const unsharedFolder = deps.os === 'posix' && !deps.signal.aborted ? await deps.unsharedFolder?.() : undefined;
  // each line as it arrives: the steps advance live, and the security events reach the log; the outcome reads them all again
  const onLine = (raw: string): void => {
    const line = repairLine(raw, params.secrets);
    if (line === undefined) return;
    if (line.kind === 'step') {
      if (line.step === current) return;
      deps.progress(current, 'done');
      current = line.step;
      deps.progress(current, 'running');
      return;
    }
    if (line.kind === 'quarantine') deps.quarantine?.(line.path);
    if (line.kind === 'deleted') deps.versionsDeleted?.();
    const text = repairLogLine(line);
    if (text !== undefined) deps.log(text);
  };
  const { lines, code, stopped } = await stageEnd(deps, deps.os === 'win32' ? buildWindowsRepair(params) : buildPosixRepair({ ...params, ...(unsharedFolder !== undefined ? { unsharedFolder } : {}) }), () => current, onLine);
  const outcome = repairOutcome(lines, code, deps.os, params.secrets);
  const cutOff = stopped !== undefined || (!outcome.ok && outcome.code === 'stageFailed');
  const planned = cutOff && outcome.quarantine === undefined ? plannedMove(lines, deps.os, params.secrets) : undefined;
  const history = carryRepair(deps.earlier, { ...outcome, ...(planned !== undefined ? { planned } : {}) });
  const failed = stopped ?? (outcome.ok ? undefined : { code: outcome.code, params: outcome.params });
  if (failed !== undefined) {
    deps.progress(current, 'failed');
    if (stopped === undefined) deps.log(`the stage failed: ${failed.code} ${JSON.stringify(failed.params)}`);
    // by this run's own move alone: a fresh folder refused since an earlier one still needs the stage
    return failedWith(failed, history, outcome.quarantine !== undefined);
  }
  for (const step of ['stop', 'private', 'quarantine'] as const) deps.progress(step, 'done');
  return connectRepaired(deps, history, 'connected with a fresh, checked server');
}
