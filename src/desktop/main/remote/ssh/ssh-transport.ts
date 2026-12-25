// The SSH transport: ssh started through main's launcher with streaming stdio and a per-call environment, stage 0 as its
// remote command, stage 1 on its stdin, and stage 1's status lines until the bridge hands stdout to the protocol. The result
// is the same Duplex the loopback transport gives Authorities, past the bridge's authentication with the daemon.
import { createReadStream, promises as fs } from 'node:fs';
import * as os from 'node:os';
import { Duplex } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { processLauncher, type LaunchedProcess, type Launcher, type ProcessExit } from '../../../../core/process-launcher';
import type { AskpassRegistration, AskpassServer } from '../../../../core/scm/askpass/askpass-server';
import { resolveSshExecutable, type SshClientChoice } from '../../../../core/system-tools';
import type { CachedPlatform, ConnectStep, HostNotice, SshFailureCode, SshPrompt, SshPromptAnswer } from '../../../preload/overlay-channels';
import type { ShellPlatform } from '../../../preload/shell-channels';
import { UnpublishedPackageMissingError, type ArtifactCache } from '../artifact-cache';
import type { ServerManifest, ServerTarget } from '../server-manifest-format';
import { resolvePlatform } from '../bootstrap/platform-detect';
import { createStageOutput, MAX_STAGE_LINE_BYTES, parseStageLine, STAGE_MARKER, StageProtocolError, type StageMessage } from '../bootstrap/probe-parse';
import { buildPosixStage1, buildWindowsStage1, validateInstallFolder } from '../bootstrap/stage1';
import { POSIX_STAGE0, stage1Frame, windowsStage0 } from '../bootstrap/stage0';
import { stageLineReader, type FixedStageResult } from '../fixed-stage';
import { runSsh, type ControlMasterPlan, type SshRun } from './control-master';
import { systemAgentAnswers } from './ssh-agent-check';
import { buildSshArgs, buildSshControlArgs, buildSshVersionArgs, SshArgumentError, type SshArgsInput } from './ssh-args';
import { attemptPrompt, rememberedAttempt, type AttemptPromptState, type RememberedAttempt } from './ssh-askpass';
import { passwdAccount, resolveSshHops, type SshAccount } from './ssh-config';
import type { HostSecrets } from './remembered-secrets';
import type { SshDestination } from './ssh-command-parse';
import { sshPercentLiteral } from './ssh-percent';
import { classifySshStderr } from './ssh-stderr';

// characters of ssh's and the bridge's stderr kept for the failure and Show log
export const MAX_STDERR_TAIL_CHARS: number = 16 * 1024;
const MAX_LOG_LINE_CHARS = 2000;
// a detection command's stdout past this is not an answer to `uname -s` or the shell echo
const MAX_DETECTION_STDOUT_BYTES = 4096;
// ssh exits with 255 when it, not the remote command, failed
const SSH_ERROR_EXIT = 255;
// OpenSSH before 8.4 uses SSH_ASKPASS only with DISPLAY set
const ASKPASS_REQUIRE_VERSION = [8, 4] as const;
const VERSION_TIMEOUT_MS = 15_000;
const HOPS_TIMEOUT_MS = 15_000;
const CONTROL_CHECK_TIMEOUT_MS = 5000;

export class SshConnectError extends Error {
  override readonly name = 'SshConnectError';
  readonly code: SshFailureCode;
  readonly params: Readonly<Record<string, string | number>>;
  // ssh's and the bridge's stderr at the failure
  readonly stderrTail: string;
  constructor(code: SshFailureCode, params: Readonly<Record<string, string | number>>, stderrTail: string) {
    super(`the SSH connection failed: ${code}`);
    this.code = code;
    this.params = params;
    this.stderrTail = stderrTail;
  }
}

export interface SshAttemptHooks {
  step(step: ConnectStep): void;
  // download or upload progress, 0 to 1, while installing
  progress(fraction: number): void;
  // hostKey answers 'connect' or 'cancel'; a secret its text, or undefined to cancel; signal aborts when ssh withdraws it
  prompt(prompt: SshPrompt, signal: AbortSignal): Promise<SshPromptAnswer | undefined>;
  notice(notice: HostNotice): void;
  // Damocles' saved key: refused (true) once the target asked its own password prompt although the key was offered; not
  // refused (false) once a new ssh authentication signed in without that prompt or a password prompt that names no host,
  // never over a master it reused
  keyRefused?(refused: boolean): void;
}

export interface ProbeReport {
  readonly target: ServerTarget;
  // <install> on the target as stage 1 resolved it
  readonly installDir: string;
  readonly notices: readonly HostNotice[];
}

export interface SshTransportResult {
  readonly stream: Duplex;
  readonly platform: CachedPlatform;
  readonly probe: ProbeReport;
  // live: the bridge keeps writing to it after the connect
  stderrTail(): string;
  // kills ssh if it still runs; the daemon and its runs keep running
  dispose(): void;
}

// the host's store, bound when the attempt began, and the prompt offering "Remember on this computer"
export interface RememberedOption {
  readonly offer: true;
  readonly secrets: HostSecrets;
}

export interface SshTransportOptions {
  // the host's name on this computer, for the askpass label
  readonly hostLabel: string;
  readonly destination: SshDestination;
  readonly osOverride?: ShellPlatform;
  readonly cachedPlatform?: CachedPlatform;
  // absent: the default ~/.damocles/server
  readonly installFolder?: string;
  // null: the default folder; absent: nothing to clean
  readonly previousInstallFolder?: string | null;
  // ssh's ForwardAgent; true only for a host known to be POSIX
  readonly forwardAgent: boolean;
  // Damocles' passwordless key once it was set up and verified
  readonly identityFile?: string;
  // the host's remembered answers, only while its Remember password setting is on
  readonly remembered?: RememberedOption;
  // aborting before the connect resolves kills ssh and rejects with cancelled
  readonly signal: AbortSignal;
  // the user started or joined the attempt (stage1.ts StageParameters.userStarted), read as stage 1 is built
  readonly userStarted: () => boolean;
  readonly hooks: SshAttemptHooks;
  // a detection ran on the host and found this platform
  savePlatform(platform: CachedPlatform): Promise<void>;
  // the first install in the new folder removed Damocles' entries from the previous one
  installFolderSettled(): Promise<void>;
  readonly askpass: AskpassServer;
  readonly manifest: ServerManifest;
  // absent for an unpublished build: the stage never downloads
  readonly releasesUrl?: string;
  readonly artifacts: ArtifactCache;
  // the e2e hook's -F file
  readonly sshConfigFile?: string;
  readonly controlMaster?: ControlMasterPlan;
  readonly log: (line: string) => void;
}

export interface SshTransportDeps {
  readonly resolveSsh: () => Promise<string | undefined>;
  // ssh's connections, with streaming stdio
  readonly launcher: () => Launcher;
  // `ssh -V` and the hops' `ssh -G`
  readonly run: SshRun;
  readonly env: Readonly<Record<string, string | undefined>>;
  // the passwd entry ssh expands `~` with
  readonly userInfo: () => SshAccount;
  // whether ssh's own agent answers with ssh's environment (systemAgentAnswers); undefined when that cannot be told
  readonly agentAnswers: (ssh: string, env: Readonly<Record<string, string | undefined>>, log: (line: string) => void) => Promise<boolean | undefined>;
}

/** The transport on this process's launcher, with the client the SSH client path setting chooses, read at each attempt. */
export function systemSshTransportDeps(choice: () => SshClientChoice): SshTransportDeps {
  return {
    resolveSsh: () => resolveSshExecutable(process.env, process.platform, choice()),
    launcher: processLauncher,
    run: runSsh,
    env: process.env,
    userInfo: () => os.userInfo(),
    agentAnswers: systemAgentAnswers,
  };
}

// The host's notice while its Forward SSH agent switch is on and this computer's client reaches no agent.
const AGENT_NOT_RUNNING_NOTICE: HostNotice = { code: 'agentNotRunning', params: {} };

export type Failure = (code: SshFailureCode, params?: Readonly<Record<string, string | number>>) => SshConnectError;

export interface Tail {
  append(text: string): void;
  text(): string;
}

export function createTail(max: number): Tail {
  let tail = '';
  return {
    append: (text) => {
      tail = (tail + text).slice(-max);
    },
    text: () => tail,
  };
}

/** A carrying program's stderr as it arrives: decoded text to append, and each whole line, cut to the log's length, to the log. */
export function followStderr(child: Pick<StageProcess, 'onData' | 'closed'>, decoder: { write(chunk: Buffer): string; end(): string }, append: (text: string) => void, log: (line: string) => void): void {
  let partial = '';
  const logLine = (line: string): void => {
    if (line.trim() !== '') log(line.slice(0, MAX_LOG_LINE_CHARS));
  };
  const take = (text: string): void => {
    append(text);
    const lines = (partial + text).split(/\r?\n/);
    // past the log's length only what the log shows of the line is kept
    partial = lines.pop()!.slice(0, MAX_LOG_LINE_CHARS);
    lines.forEach(logLine);
  };
  child.onData('stderr', (chunk) => take(decoder.write(chunk)));
  child.closed.then(() => {
    take(decoder.end());
    logLine(partial);
  }, () => undefined);
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The major and minor version `ssh -V` names, as OpenSSH or OpenSSH_for_Windows. */
export function parseSshVersion(output: string): readonly [number, number] | undefined {
  const match = /OpenSSH(?:_for_Windows)?_(\d+)\.(\d+)/.exec(output);
  return match ? [Number(match[1]), Number(match[2])] : undefined;
}

const versions = new Map<string, Promise<readonly [number, number] | undefined>>();

/** The version `ssh -V` names for this client, read once per path; a start that failed is tried again by the next call. */
export function sshVersion(ssh: string, run: SshRun = runSsh): Promise<readonly [number, number] | undefined> {
  let version = versions.get(ssh);
  if (!version) {
    const started = run(ssh, buildSshVersionArgs(), VERSION_TIMEOUT_MS).then(({ stdout, stderr }) => parseSshVersion(`${stderr}${stdout}`));
    started.catch(() => {
      if (versions.get(ssh) === started) versions.delete(ssh);
    });
    versions.set(ssh, started);
    version = started;
  }
  return version;
}

async function sshVersionOrFail(ssh: string, run: SshRun, log: (line: string) => void, failure: Failure): Promise<readonly [number, number] | undefined> {
  try {
    return await sshVersion(ssh, run);
  } catch (err) {
    log(`ssh -V did not run: ${messageOf(err)}`);
    throw failure('unknown', { reason: 'spawn' });
  }
}

/**
 * The askpass variables of one call, on top of this process's environment; never set in process.env itself. DISPLAY is added
 * for an OpenSSH older than 8.4, and for a version `ssh -V` did not name, unless the environment has one.
 */
export function sshCallEnv(base: Readonly<Record<string, string | undefined>>, askpass: Readonly<Record<string, string>>, version: readonly [number, number] | undefined): Record<string, string | undefined> {
  const picked = Object.fromEntries(Object.entries(askpass).filter(([key]) => key === 'SSH_ASKPASS' || key === 'SSH_ASKPASS_REQUIRE' || key.startsWith('DAMOCLES_ASKPASS_')));
  const old = version === undefined || version[0] < ASKPASS_REQUIRE_VERSION[0] || (version[0] === ASKPASS_REQUIRE_VERSION[0] && version[1] < ASKPASS_REQUIRE_VERSION[1]);
  return { ...base, ...picked, ...(old && !base['DISPLAY'] ? { DISPLAY: 'damocles:0' } : {}) };
}

function folderFailure(options: SshTransportOptions): { readonly reason: string } | undefined {
  for (const folder of [options.installFolder, options.previousInstallFolder]) {
    if (typeof folder !== 'string') continue;
    const check = validateInstallFolder(folder);
    if (!check.ok) return { reason: check.reason };
  }
  return undefined;
}

const samePlatform = (a: CachedPlatform | undefined, b: CachedPlatform): boolean => a !== undefined && a.os === b.os && a.defaultShell === b.defaultShell;

interface LaunchedSsh {
  readonly child: LaunchedProcess;
  // ssh's stderr from before the remote command's first output, the only part ssh's own failures are read from
  sshStderr(): string;
}

// The arguments, or the attempt's failure when ssh-args.ts refuses one; the reason is logged.
function sshArgsOrFail(input: SshArgsInput, log: (line: string) => void, failure: Failure): string[] {
  try {
    return buildSshArgs(input);
  } catch (err) {
    if (!(err instanceof SshArgumentError)) throw err;
    log(`ssh's arguments were refused: ${err.message}`);
    throw failure('unknown', { reason: 'sshArguments' });
  }
}

/** ssh on the launcher; its stderr goes to the attempt's tail and to the log line by line, decoded across chunks. */
function launchSsh(deps: SshTransportDeps, file: string, env: Record<string, string | undefined>, args: SshArgsInput, tail: Tail, log: (line: string) => void, failure: Failure): LaunchedSsh {
  // Win32-OpenSSH drops stdout bytes while its stdin is written unless its stdio is overlapped, as its own sshd gives a
  // command's; Node treats 'overlapped' as 'pipe' elsewhere
  const child = deps.launcher().launch({ file, args: sshArgsOrFail(args, log, failure), env, stdio: ['overlapped', 'overlapped', 'overlapped'], windowsHide: true });
  const beforeOutput = createTail(MAX_STDERR_TAIL_CHARS);
  let output = false;
  child.onData('stdout', () => {
    output = true;
  });
  followStderr(child, new StringDecoder('utf8'), (text) => {
    tail.append(text);
    if (!output) beforeOutput.append(text);
  }, log);
  return { child, sshStderr: () => beforeOutput.text() };
}

/** The exit once every output stream closed; a process that could not start, or whose worker died, fails as unknown. */
function exitOf(child: LaunchedProcess, log: (line: string) => void, failure: Failure): Promise<ProcessExit> {
  return Promise.all([child.exited, child.closed]).then(([exit]) => exit, (err: unknown) => {
    log(`ssh did not run: ${messageOf(err)}`);
    throw failure('unknown', { reason: 'spawn' });
  });
}

/** The failure an ssh that ended reports; ssh's own messages count only when ssh, not the remote command, failed. */
function endedFailure(code: number | null, sshStderr: string, aborted: boolean, state: AttemptPromptState, failure: Failure): SshConnectError {
  if (aborted || state.cancelled) return failure('cancelled');
  if (state.hostKeyRefused) return failure('hostKeyRefused');
  const classified = code === SSH_ERROR_EXIT ? classifySshStderr(sshStderr) : undefined;
  return classified ? failure(classified.code, classified.params) : failure('unknown', { reason: 'sshExited', exitCode: code ?? -1 });
}

// The attempt's registration with main's askpass server; a server that cannot register fails the attempt as unknown.
async function registerOrFail(askpass: AskpassServer, label: string, prompt: Parameters<AskpassServer['register']>[2], log: (line: string) => void, failure: Failure): Promise<AskpassRegistration> {
  try {
    return await askpass.register('interactive', label, prompt);
  } catch (err) {
    log(`the askpass server could not register the attempt: ${messageOf(err)}`);
    throw failure('unknown', { reason: 'askpass' });
  }
}

interface AttemptMemoryInput {
  readonly ssh: string;
  readonly version: readonly [number, number] | undefined;
  readonly destination: SshDestination;
  readonly sshConfigFile?: string;
  readonly remembered?: RememberedOption;
  readonly signal: AbortSignal;
  readonly run: SshRun;
  readonly userInfo: () => SshAccount;
  readonly log: (line: string) => void;
}

// What an attempt answers for the user: docs/invariants.md "Remote daemon and wire", remembered ssh passwords.
function attemptMemory(input: AttemptMemoryInput): RememberedAttempt {
  return rememberedAttempt({
    offer: input.remembered?.offer ?? false,
    ...(input.remembered ? { secrets: input.remembered.secrets } : {}),
    // ssh expands `~` in an IdentityFile with the passwd entry's home, never HOME
    home: passwdAccount(input.log, input.userInfo)?.homedir,
    sshVersion: input.version,
    hops: () => resolveSshHops({
      ssh: input.ssh,
      destination: input.destination,
      ...(input.sshConfigFile !== undefined ? { configFile: input.sshConfigFile } : {}),
      signal: input.signal,
      run: (file, args, runSignal) => input.run(file, args, HOPS_TIMEOUT_MS, runSignal),
    }),
    log: input.log,
  });
}

/**
 * Whether the attempt's first ssh authenticates anew rather than over a running master: always without a master (Win32-OpenSSH
 * has none), else as `ssh -O check` finds Damocles' own one; undefined when the user's ssh config decides the master or the
 * check gives no answer.
 */
async function signsInAnew(ssh: string, options: SshTransportOptions, run: SshRun, log: (line: string) => void): Promise<boolean | undefined> {
  const plan = options.controlMaster;
  if (plan?.kind === 'off') return true;
  if (plan?.kind !== 'damocles') return undefined;
  try {
    const { code } = await run(ssh, buildSshControlArgs(options.destination, options.sshConfigFile, plan.controlPath, 'check'), CONTROL_CHECK_TIMEOUT_MS, options.signal);
    log(`ssh -O check on Damocles' master: ${code === 0 ? 'running' : code === null ? 'no answer in time' : `none (exit ${code})`}`);
    return code === null ? undefined : code !== 0;
  } catch (err) {
    log(`ssh -O check on Damocles' master did not run: ${messageOf(err)}`);
    return undefined;
  }
}

/** Connects, detects the platform when needed, runs the probe and the install, and resolves once the bridge authenticated. */
export async function startSshTransport(options: SshTransportOptions, deps: SshTransportDeps = systemSshTransportDeps(() => ({}))): Promise<SshTransportResult> {
  const { hooks, log, signal } = options;
  const stderr = createTail(MAX_STDERR_TAIL_CHARS);
  const failure: Failure = (code, params = {}) => new SshConnectError(code, params, stderr.text());
  if (signal.aborted) throw failure('cancelled');
  const folder = folderFailure(options);
  if (folder) throw failure('installFolderInvalid', folder);
  const ssh = await deps.resolveSsh();
  if (ssh === undefined) throw failure('unknown', { reason: 'sshMissing' });
  hooks.step('connecting');
  const state: AttemptPromptState = { hostKeyRefused: false, cancelled: false };
  // reached at ssh's first question, or once the remote command ran, which a key that needed no question proves
  let authenticating = false;
  const reachAuthenticating = (): void => {
    if (authenticating) return;
    authenticating = true;
    hooks.step('authenticating');
  };
  const ask = (prompt: SshPrompt, promptSignal: AbortSignal): Promise<SshPromptAnswer | undefined> => {
    reachAuthenticating();
    return hooks.prompt(prompt, promptSignal);
  };
  let remembered: RememberedAttempt | undefined;
  // authentication is proven by the remote command's output or a detection's exit, never by ssh's first question
  const proven = (): void => {
    reachAuthenticating();
    remembered?.authenticated();
  };
  let registration: AskpassRegistration | undefined;
  let bridged = false;
  try {
    const version = await sshVersionOrFail(ssh, deps.run, log, failure);
    // a password typed for the detection answers stage 0's ssh too: Windows' OpenSSH has no master connection to share
    remembered = attemptMemory({ ssh, version, destination: options.destination, ...(options.sshConfigFile !== undefined ? { sshConfigFile: options.sshConfigFile } : {}), ...(options.remembered ? { remembered: options.remembered } : {}), signal, run: deps.run, userInfo: deps.userInfo, log });
    // each verdict once per attempt, and only for a record whose Damocles key was set up
    let targetAsked = false;
    // a password may have signed in that no one can tell was the target's, so the sign-in proves nothing of the key
    let unknownAsked = false;
    const passwordAsked = options.identityFile === undefined ? undefined : (by: 'target' | 'unknown'): void => {
      if (by === 'unknown') {
        unknownAsked = true;
        return;
      }
      if (targetAsked) return;
      targetAsked = true;
      log(`${options.hostLabel} asked for its password although Damocles' key was offered`);
      hooks.keyRefused?.(true);
    };
    registration = await registerOrFail(options.askpass, `ssh ${options.hostLabel}`, attemptPrompt(ask, state, log, remembered, passwordAsked), log, failure);
    const env = sshCallEnv(deps.env, registration.env, version);
    // asked before the first ssh starts, which then becomes the master or rides the one found
    const anew = options.identityFile === undefined ? undefined : await signsInAnew(ssh, options, deps.run, log);
    let keyTaken = false;
    // once per attempt, and only once its ssh signed in, so an attempt that never reaches the host checks nothing
    let agentCheck: Promise<void> | undefined;
    const signedIn = (): void => {
      proven();
      if (anew === true && !targetAsked && !unknownAsked && !keyTaken) {
        keyTaken = true;
        hooks.keyRefused?.(false);
      }
      if (!options.forwardAgent) return;
      agentCheck ??= deps.agentAnswers(ssh, env, log).then((answers) => {
        if (answers === false) hooks.notice(AGENT_NOT_RUNNING_NOTICE);
      }, (err: unknown) => log(`checking for an SSH agent failed: ${messageOf(err)}`));
    };
    const spawn = (command: string): LaunchedSsh => {
      // an abort during an await before this reached no listener, so it stops the attempt here
      if (signal.aborted) throw failure('cancelled');
      return launchSsh(deps, ssh, env, {
        destination: options.destination,
        forwardAgent: options.forwardAgent,
        ...(options.identityFile !== undefined ? { identityFile: sshPercentLiteral(options.identityFile) } : {}),
        command,
        ...(options.sshConfigFile !== undefined ? { configFile: options.sshConfigFile } : {}),
        ...(options.controlMaster !== undefined ? { controlMaster: options.controlMaster } : {}),
      }, stderr, log, failure);
    };
    const whileAttempting = <T>(child: LaunchedProcess, run: Promise<T>): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        const abort = (): void => {
          child.kill();
          reject(failure('cancelled'));
        };
        signal.addEventListener('abort', abort, { once: true });
        run.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
      });

    let detected = false;
    const runDetection = async (command: string): Promise<string> => {
      detected = true;
      const { child, sshStderr } = spawn(command);
      let stdout = Buffer.alloc(0);
      child.onData('stdout', (chunk) => {
        if (stdout.length < MAX_DETECTION_STDOUT_BYTES) stdout = Buffer.concat([stdout, chunk]).subarray(0, MAX_DETECTION_STDOUT_BYTES);
      });
      child.end();
      const exit = await whileAttempting(child, exitOf(child, log, failure));
      // killed by a signal, ssh proved nothing, as when it failed itself
      if (exit.code === SSH_ERROR_EXIT || exit.code === null) throw endedFailure(exit.code, sshStderr(), signal.aborted, state, failure);
      signedIn();
      return stdout.toString('utf8');
    };
    const resolved = await resolvePlatform(options.osOverride, options.cachedPlatform, { run: runDetection });
    if (!resolved.ok) throw failure('unsupportedOs', { os: resolved.os });
    const platform = resolved.platform;
    // the cache only spares the next connect a detection
    if (detected && !samePlatform(options.cachedPlatform, platform)) await options.savePlatform(platform).catch((err: unknown) => log(`saving the detected platform failed: ${messageOf(err)}`));

    const stageParams = {
      manifest: options.manifest,
      userStarted: options.userStarted(),
      ...(options.releasesUrl !== undefined ? { releasesUrl: options.releasesUrl } : {}),
      ...(options.installFolder !== undefined ? { installFolder: options.installFolder } : {}),
      ...(options.previousInstallFolder !== undefined ? { previousInstallFolder: options.previousInstallFolder } : {}),
    };
    const stage1 = platform.os === 'win32' ? buildWindowsStage1(stageParams) : buildPosixStage1(stageParams);
    const { child, sshStderr } = spawn(platform.os === 'win32' ? windowsStage0(platform.defaultShell ?? 'cmd') : POSIX_STAGE0);
    const ended = (code: number | null): SshConnectError => endedFailure(code, sshStderr(), signal.aborted, state, failure);
    const result = await whileAttempting(child, runStage(child, stage1, { ...options, cache: 'none' }, failure, ended, signedIn, log));
    // the host's notices stop changing once the attempt connected
    await agentCheck;
    bridged = true;
    registration.dispose();
    return {
      stream: result.stream,
      platform,
      probe: result.probe,
      stderrTail: () => stderr.text(),
      dispose: () => child.kill(),
    };
  } finally {
    remembered?.end();
    if (!bridged) registration?.dispose();
  }
}

export interface StageResult {
  readonly stream: Duplex;
  readonly probe: ProbeReport;
}

// Where a stage's cache request is answered from: none (SSH, whose target may ask nothing of this computer's cache, so a
// request is a protocol failure), the artifact cache's own folder (WSL), or a function that puts the target's package where
// the stage copies it from and resolves whether it is there (a container).
export type StageCache = 'none' | 'artifactFolder' | ((target: ServerTarget) => Promise<boolean>);

// What stage 1 asks of the app while it runs: the package to upload, or on WSL and in a container to fill the cache it copies from.
export type StageRunOptions = Pick<SshTransportOptions, 'manifest' | 'artifacts' | 'installFolderSettled'> & {
  readonly hooks: Pick<SshAttemptHooks, 'step' | 'progress' | 'notice'>;
  readonly cache: StageCache;
  // each stdout line before the bridge that is no status line
  readonly onOther?: (line: string) => void;
};

// The parts of a started stage 0 runStage drives: a local process, or an exec stream through an SSH host's daemon.
export type StageProcess = Pick<LaunchedProcess, 'onData' | 'write' | 'end' | 'kill' | 'exited' | 'closed'>;

const BRIDGE_MARKER = Buffer.from(STAGE_MARKER);

/** A started bridge's stdout and stdin as one Duplex; ending it ends the bridge and leaves the daemon running. */
function bridgeDuplex(child: StageProcess): { readonly stream: Duplex; readonly ended: () => void } {
  let ended = false;
  const stream = new Duplex({
    read: () => undefined,
    write: (chunk: Buffer, _encoding, callback) => {
      child.write(chunk).then(() => callback(), callback);
    },
    writev: (chunks, callback) => {
      child.write(Buffer.concat(chunks.map(({ chunk }) => chunk as Buffer))).then(() => callback(), callback);
    },
    final: (callback) => {
      child.end();
      callback();
    },
    destroy: (err, callback) => {
      if (!ended) child.kill();
      callback(err);
    },
  });
  return { stream, ended: () => { ended = true; } };
}

/**
 * Writes stage 1 to the started stage 0 and follows its status lines until the bridge takes stdout over; resolves the bridge's
 * stream and the probe's report, rejects with the stage's failure or ended(code) for a stage 0 that exited first.
 */
export function runStage(
  child: StageProcess,
  stage1: string,
  options: StageRunOptions,
  failure: Failure,
  ended: (code: number | null) => SshConnectError,
  authenticated: () => void,
  log: (line: string) => void,
): Promise<StageResult> {
  const { hooks } = options;
  return new Promise<StageResult>((resolve, reject) => {
    let settled = false;
    const notices: HostNotice[] = [];
    let target: ServerTarget | undefined;
    let installDir: string | undefined;
    let bridge: ReturnType<typeof bridgeDuplex> | undefined;
    let proven = false;
    const output = createStageOutput();
    const fail = (error: SshConnectError): void => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(error);
    };

    const upload = async (): Promise<void> => {
      const pkg = target && options.manifest.packages[target];
      if (!target || !pkg) throw new StageProtocolError('an upload request before the probe named a packaged target');
      const file = await options.artifacts.packagePath(target);
      const { size } = await fs.stat(file);
      // the stage reads exactly the announced length, and every byte after it is the protocol's
      if (size !== pkg.size) throw new Error(`${file} holds ${size} bytes where the manifest names ${pkg.size}`);
      log(`uploading the ${target} package from this computer`);
      await child.write(`${pkg.size}\n`);
      let sent = 0;
      for await (const chunk of createReadStream(file, { end: pkg.size - 1 })) {
        await child.write(chunk as Buffer);
        sent += (chunk as Buffer).length;
        hooks.progress(Math.min(1, sent / pkg.size));
      }
    };

    // the stage copies from the cache folder it was given; ArtifactCache puts every packagePath answer in packageFolder()
    const fillCache = async (): Promise<void> => {
      const { cache } = options;
      if (cache === 'none') throw new StageProtocolError('a cache request from a stage that copies from no cache');
      if (!target || !options.manifest.packages[target]) throw new StageProtocolError('a cache request before the probe named a packaged target');
      let ready = false;
      try {
        if (cache === 'artifactFolder') {
          await options.artifacts.packagePath(target);
          ready = true;
        } else {
          ready = await cache(target);
        }
      } catch (err) {
        log(`the package for ${target} is not in the cache: ${messageOf(err)}`);
      }
      await child.write(ready ? 'ready\n' : 'none\n');
    };

    const handle = (message: StageMessage): void => {
      switch (message.kind) {
        case 'step':
          hooks.step(message.step);
          return;
        case 'progress':
          hooks.progress(message.fraction);
          return;
        case 'notice':
          notices.push(message.notice);
          hooks.notice(message.notice);
          return;
        case 'probe':
          target = message.target;
          installDir = message.install;
          return;
        case 'fail':
          fail(failure(message.code, message.params));
          return;
        case 'upload':
          upload().catch((err: unknown) => {
            if (settled) return;
            log(`the upload failed: ${messageOf(err)}`);
            fail(err instanceof StageProtocolError
              ? failure('bridgeFailed', { reason: 'stageProtocol' })
              : failure('downloadAndUploadFailed', err instanceof UnpublishedPackageMissingError ? { reason: 'unpublished' } : {}));
          });
          return;
        case 'cache':
          fillCache().catch((err: unknown) => {
            if (settled) return;
            log(`answering the cache request failed: ${messageOf(err)}`);
            fail(failure('bridgeFailed', { reason: 'stageProtocol' }));
          });
          return;
        case 'copyFailed':
          log(`copying the package from the cache failed at ${message.reason}; the stage asks for the upload`);
          return;
        case 'downloadFailed':
          log(`download try ${message.attempt} failed: ${message.reason}`);
          return;
        case 'settled':
          options.installFolderSettled().catch((err: unknown) => log(`recording the settled install folder failed: ${messageOf(err)}`));
          return;
        case 'bridge':
          return;
      }
    };

    // The bridge's first bytes while they may still be its fail line, written where the handshake would start: a bridge the
    // host's security floor refuses starts no daemon. Bytes that are not that line are the protocol's.
    let opening: Buffer | undefined = Buffer.alloc(0);
    const fromBridge = (stream: Duplex, chunk: Uint8Array): void => {
      if (opening === undefined) {
        stream.push(chunk);
        return;
      }
      opening = Buffer.concat([opening, chunk]);
      const end = opening.indexOf(0x0a);
      const marked = BRIDGE_MARKER.subarray(0, opening.length).equals(opening.subarray(0, BRIDGE_MARKER.length));
      if (marked && end < 0 && opening.length <= MAX_STAGE_LINE_BYTES) return;
      const bytes = opening;
      opening = undefined;
      let refusal: StageMessage | undefined;
      try {
        refusal = marked && end >= 0 ? parseStageLine(bytes.subarray(0, end).toString('utf8').replace(/\r$/, '')) : undefined;
      } catch (err) {
        if (!(err instanceof StageProtocolError)) throw err;
      }
      if (refusal?.kind === 'fail') {
        log(`the bridge started no server: ${refusal.code}`);
        stream.destroy(failure(refusal.code, refusal.params));
        return;
      }
      stream.push(bytes);
    };

    child.onData('stdout', (chunk) => {
      if (bridge) {
        fromBridge(bridge.stream, chunk);
        return;
      }
      if (settled) return;
      try {
        if (!proven) {
          proven = true;
          authenticated();
        }
        const { lines, rest, error } = output.push(chunk);
        for (const { text, message } of lines) {
          if (message) handle(message);
          else if (text.trim() !== '') {
            log(`target output: ${text.slice(0, MAX_LOG_LINE_CHARS)}`);
            options.onOther?.(text);
          }
          if (settled) return;
        }
        if (error) throw error;
        if (rest === undefined) return;
        if (!target || installDir === undefined) throw new StageProtocolError('the bridge started before the probe reported');
        bridge = bridgeDuplex(child);
        if (rest.length > 0) fromBridge(bridge.stream, rest);
        settled = true;
        resolve({ stream: bridge.stream, probe: { target, installDir, notices } });
      } catch (err) {
        if (err instanceof StageProtocolError) {
          log(err.message);
          fail(failure('bridgeFailed', { reason: 'stageProtocol' }));
          return;
        }
        log(`reading stage 1's output failed: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
        fail(failure('unknown', { reason: 'stageOutput' }));
      }
    });
    child.exited.then((exit) => {
      if (bridge) {
        bridge.ended();
        log(`ssh exited with code ${String(exit.code)}`);
      }
    }, () => bridge?.ended());
    child.closed.then(() => {
      if (bridge) {
        const { stream } = bridge;
        // destroy() drops what the reader has not taken yet, so the stream goes once its end was read
        stream.once('end', () => stream.destroy());
        stream.push(null);
        return;
      }
      // closed resolves only after exited did
      void child.exited.then((exit) => fail(ended(exit.code)));
    }, (err: unknown) => {
      if (bridge) bridge.stream.destroy(err instanceof Error ? err : new Error(String(err)));
      else fail(failure('unknown', { reason: 'spawn' }));
    });
    child.write(stage1Frame(stage1)).catch((err: unknown) => log(`writing stage 1 failed: ${messageOf(err)}`));
  });
}

export interface SshStageOptions {
  readonly hostLabel: string;
  readonly destination: SshDestination;
  // the host's platform, known from its connection
  readonly platform: CachedPlatform;
  readonly identityFile?: string;
  readonly sshConfigFile?: string;
  readonly controlMaster?: ControlMasterPlan;
  // the host's remembered answers, only while its Remember password setting is on: the hops a connect signs in to
  readonly remembered?: RememberedOption;
  readonly askpass: AskpassServer;
  readonly prompt: SshAttemptHooks['prompt'];
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
  // each status line as it arrives, before the stage ends
  readonly onLine?: (line: string) => void;
}

/**
 * A fixed stage run over ssh as stage 1 is: stage 0 as the remote command and the script on its stdin. Resolves the remote exit
 * code and every `@@DAMOCLES` line the script printed; rejects with SshConnectError when ssh itself failed.
 */
export async function runSshStage(options: SshStageOptions, script: string, deps: SshTransportDeps = systemSshTransportDeps(() => ({}))): Promise<FixedStageResult> {
  const { log, signal } = options;
  const stderr = createTail(MAX_STDERR_TAIL_CHARS);
  const state: AttemptPromptState = { hostKeyRefused: false, cancelled: false };
  const failure: Failure = (code, params = {}) => new SshConnectError(code, params, stderr.text());
  if (signal.aborted) throw failure('cancelled');
  const ssh = await deps.resolveSsh();
  if (ssh === undefined) throw failure('unknown', { reason: 'sshMissing' });
  let registration: AskpassRegistration | undefined;
  let remembered: RememberedAttempt | undefined;
  try {
    const version = await sshVersionOrFail(ssh, deps.run, log, failure);
    remembered = attemptMemory({ ssh, version, destination: options.destination, ...(options.sshConfigFile !== undefined ? { sshConfigFile: options.sshConfigFile } : {}), ...(options.remembered ? { remembered: options.remembered } : {}), signal, run: deps.run, userInfo: deps.userInfo, log });
    registration = await registerOrFail(options.askpass, `ssh ${options.hostLabel}`, attemptPrompt(options.prompt, state, log, remembered), log, failure);
    const env = sshCallEnv(deps.env, registration.env, version);
    // an abort during an await before this reached no listener, so it stops the stage here
    if (signal.aborted) throw failure('cancelled');
    const { child, sshStderr } = launchSsh(deps, ssh, env, {
      destination: options.destination,
      forwardAgent: false,
      ...(options.identityFile !== undefined ? { identityFile: sshPercentLiteral(options.identityFile) } : {}),
      command: options.platform.os === 'win32' ? windowsStage0(options.platform.defaultShell ?? 'cmd') : POSIX_STAGE0,
      ...(options.sshConfigFile !== undefined ? { configFile: options.sshConfigFile } : {}),
      ...(options.controlMaster !== undefined ? { controlMaster: options.controlMaster } : {}),
    }, stderr, log, failure);
    const abort = (): void => child.kill();
    signal.addEventListener('abort', abort, { once: true });
    const stage = stageLineReader({ log, onLine: options.onLine });
    let proven = false;
    child.onData('stdout', (chunk) => {
      // the remote command's first output proves ssh signed in
      if (!proven) {
        proven = true;
        remembered?.authenticated();
      }
      stage.push(chunk);
    });
    // an ssh that ended before reading the script reports through its exit
    child.write(stage1Frame(script)).catch((err: unknown) => log(`writing the stage failed: ${messageOf(err)}`));
    const exit = await exitOf(child, log, failure).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted || state.cancelled || state.hostKeyRefused || exit.code === SSH_ERROR_EXIT) throw endedFailure(exit.code, sshStderr(), signal.aborted, state, failure);
    return { code: exit.code, lines: stage.lines };
  } finally {
    remembered?.end();
    registration?.dispose();
  }
}
