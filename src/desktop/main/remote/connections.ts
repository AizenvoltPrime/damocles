import { randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import {
  SSH_FAILURE_CODES,
  type CachedPlatform,
  type BuildLog,
  type ConnectFailure,
  type ConnectStep,
  type ConnectStepEvent,
  type HostNotice,
  type SshFailureCode,
  type SshPrompt,
  type SshPromptAnswer,
} from '../../preload/overlay-channels';
import type { ProjectConnection } from '../../preload/shell-channels';
import type { HostRemoved } from '../../../shared/host-connection';
import type { ContainerHostRecord, HostRecord, SshHostRecord, WslHostRecord } from './host-store';
import type { LoopAttempt } from './reconnect';
import { knownHostsRemoveCommand, SshConnectError, type SshAttemptHooks } from './ssh';

// a watched container's build and the steps stage 1 reports on the target, which outlast any fixed bound
const STAGE_STEPS: ReadonlySet<Attempt['step']> = new Set<Attempt['step']>(['building', 'checking', 'installing', 'starting']);

// userStarted: the user started or joined the attempt, so its stage 1 installs where Remove Damocles server ran; read when stage 1
// is built, which a user joining an automatic attempt before then still reaches
export interface SshStartRequest {
  readonly host: SshHostRecord;
  readonly signal: AbortSignal;
  readonly userStarted: () => boolean;
  readonly hooks: SshAttemptHooks;
  readonly savePlatform: (platform: CachedPlatform) => Promise<void>;
  readonly installFolderSettled: () => Promise<void>;
}

export interface WslStartRequest {
  readonly host: WslHostRecord;
  readonly signal: AbortSignal;
  readonly userStarted: () => boolean;
  readonly hooks: SshAttemptHooks;
  readonly installFolderSettled: () => Promise<void>;
}

export interface ContainerStartRequest {
  readonly host: ContainerHostRecord;
  readonly signal: AbortSignal;
  readonly userStarted: () => boolean;
  // building while `devcontainer up` runs, then the stage's steps; buildLog: the log's lines as they come
  readonly hooks: Pick<SshAttemptHooks, 'step' | 'progress' | 'notice'> & { buildLog(log: BuildLog): void };
  // a user watches the attempt in the Connect dialog now; only then may it ask, or build
  readonly watched: () => boolean;
  readonly installFolderSettled: () => Promise<void>;
}

// How long build log lines gather before the attempt's change is told, so a fast log does not resend the attempt per line.
export const BUILD_LOG_PUSH_MS = 100;

// A running ssh or wsl.exe bridge: its byte stream past the bridge's authentication, and ssh's stderr tail for Show log.
export interface SshStarted {
  readonly stream: Duplex;
  stderrTail(): string;
  dispose(): void;
}

export interface RemoteConnectionsDeps {
  readonly host: (hostId: string) => HostRecord | undefined;
  // starts ssh and the bridge; rejects with an error carrying code (an SshFailureCode), params and stderrTail
  readonly startSsh: (request: SshStartRequest) => Promise<SshStarted>;
  // starts wsl.exe and the bridge in a distro, rejecting as startSsh does
  readonly startWsl: (request: WslStartRequest) => Promise<SshStarted>;
  // runs devcontainer up when the container needs it, then execs the bridge in the container, rejecting as startSsh does
  readonly startContainer: (request: ContainerStartRequest) => Promise<SshStarted>;
  readonly savePlatform: (hostId: string, platform: CachedPlatform) => Promise<void>;
  readonly installFolderSettled: (hostId: string) => Promise<void>;
  // Authorities.connect for the host's authority key: the transport below, then hello, welcome and attach, and what the attached
  // host's connect waits on, which ends once cancelled aborts
  readonly connect: (hostId: string, cancelled: AbortSignal) => Promise<void>;
  // the host's connection: usable, held while suspect, or neither (none, or its transport lost)
  readonly connection: (hostId: string) => 'usable' | 'suspect' | undefined;
  // an attempt, a prompt or a host's notices changed
  readonly changed: (hostId: string) => void;
  // the transport's verdict on Damocles' key (SshAttemptHooks.keyRefused); attempt is its number, as attemptsStarted counts
  readonly keyRefused: (hostId: string, refused: boolean, attempt: number) => void;
  readonly log: (line: string) => void;
}

interface PendingPrompt {
  readonly id: string;
  readonly prompt: SshPrompt;
  readonly answer: (value: SshPromptAnswer | undefined) => void;
}

interface Attempt {
  readonly id: string;
  // 1 for the first attempt this manager started, counting every host's
  readonly number: number;
  readonly hostId: string;
  readonly transport: 'ssh' | 'wsl' | 'container';
  readonly controller: AbortController;
  buildLog?: BuildLog | undefined;
  // a build log change waits for this timer to tell it
  logTimer?: NodeJS.Timeout | undefined;
  step: ConnectStep | 'connected' | 'failed';
  readonly visited: ConnectStep[];
  progress?: number | undefined;
  prompt?: PendingPrompt | undefined;
  failure?: ConnectFailure;
  // the failure the started bridge itself reported, where the handshake would start
  refusal?: ConnectError;
  readonly notices: HostNotice[];
  // a user waits on it in the Connect dialog; an attempt nobody watches holds its prompt behind the sign-in banner
  watched: boolean;
  // the user started or joined it (SshStartRequest.userStarted)
  user: boolean;
  // settles once the attempt connected or failed, rejecting with the transport's or the handshake's error
  done: Promise<void>;
  // a fixed stage (withPrompts), which is no connect
  readonly stage?: true;
  // a devcontainer's attempt that connected, whose workspace folder then did not open as a project
  folderFailed?: boolean;
}

interface HostState {
  attempt?: Attempt;
  started?: SshStarted | undefined;
  // the latest transport's that started or failed; a bridge that closes, that one or an older one, leaves it
  stderrTail: () => string;
  // the device that removed the host's server (HostRemoved), until the next attempt starts
  removedBy?: string;
}

// An error the transport throws: an SshFailureCode with its parameters and ssh's stderr tail.
interface ConnectError {
  readonly code: SshFailureCode;
  readonly params: Readonly<Record<string, string | number>>;
  readonly stderrTail?: string;
}

function isConnectError(err: unknown): err is ConnectError {
  if (!(err instanceof Error)) return false;
  const { code, params } = err as Partial<ConnectError>;
  return (SSH_FAILURE_CODES as readonly unknown[]).includes(code) && typeof params === 'object' && params !== null;
}

const BOUNDED_PARAM_CHARS = 500;

/** The failure an attempt shows: the transport's code, else the handshake's reason. */
export function failureOf(err: unknown): ConnectFailure {
  if (isConnectError(err)) {
    const host = err.params['host'];
    // the one text the changed-key dialog shows and copies
    return { code: err.code, params: err.code === 'hostKeyChanged' && typeof host === 'string' ? { ...err.params, command: knownHostsRemoveCommand(host) } : err.params };
  }
  return { code: 'handshakeFailed', params: { reason: (err instanceof Error ? err.message : String(err)).slice(0, BOUNDED_PARAM_CHARS) } };
}

/** Whether an attempt ended because the user cancelled it, which leaves its host offline rather than failed. */
export function isCancelled(err: unknown): boolean {
  return isConnectError(err) && err.code === 'cancelled';
}

/**
 * The saved hosts' connection attempts, over ssh, wsl.exe or a container's exec (docs/invariants.md "Remote connections and
 * credentials"): one attempt per host at a time, shared by
 * every caller, with its steps, the prompt ssh waits on and its failure. Authorities keeps the connection itself; this
 * manager is the ssh transport it calls; reconnect.ts decides when a dropped connection is attempted again.
 */
export class RemoteConnections {
  private readonly deps: RemoteConnectionsDeps;
  private readonly hosts = new Map<string, HostState>();
  // hosts whose Forget host began: their records stay until the forget ends, but nothing reaches them again
  private readonly forgotten = new Set<string>();
  private started = 0;
  private disposed = false;

  constructor(deps: RemoteConnectionsDeps) {
    this.deps = deps;
  }

  /**
   * Connects the host, or joins its attempt in flight; resolves the attempt's id at once. watched: a user waits on it in the
   * Connect dialog, so a prompt shows there instead of behind the sign-in banner. A suspect connection is joined, since only
   * the keepalive timeout decides a drop, unless force (Reconnect now) gives up its transport. A watched join tells the attempt
   * as it stands, so the dialog that started it shows main's step, never one of its own. user: the user's gesture started
   * it (Connect, Reconnect, opening a project or chat), which installs where Remove Damocles server ran; absent: automatic.
   */
  connect(hostId: string, watched: boolean, options: { readonly force?: boolean; readonly user?: boolean } = {}): string {
    if (this.disposed) throw new Error('The app is quitting');
    const record = this.host(hostId);
    if (!record) throw new Error(`No saved host ${hostId}`);
    const state = this.stateOf(hostId);
    const running = this.running(state);
    if (running?.stage) throw new Error(`A stage runs on ${hostId}; connect once it finished`);
    if (running) {
      if (options.user === true) running.user = true;
      if (watched) {
        running.watched = true;
        this.deps.changed(hostId);
      }
      return running.id;
    }
    const held = this.deps.connection(hostId);
    if (state.attempt?.step === 'connected' && (held === 'usable' || (held === 'suspect' && options.force !== true))) {
      if (watched) this.deps.changed(hostId);
      return state.attempt.id;
    }
    const attempt: Attempt = { id: randomUUID(), number: ++this.started, hostId, transport: record.kind, controller: new AbortController(), step: 'connecting', visited: ['connecting'], notices: [], watched, user: options.user === true, done: Promise.resolve() };
    state.attempt = attempt;
    delete state.removedBy;
    this.deps.changed(hostId);
    const { signal } = attempt.controller;
    attempt.done = this.deps.connect(hostId, signal).then(() => {
      // a cancel after the handshake reached nothing that would have thrown
      if (signal.aborted) throw new SshConnectError('cancelled', {}, state.stderrTail());
    }).then(() => {
      if (state.attempt !== attempt) return;
      endBuildLog(attempt, false);
      attempt.step = 'connected';
      attempt.prompt = undefined;
      this.deps.changed(hostId);
    }, (err: unknown) => {
      // Cancel, Escape or Disconnect Host ended it, whatever the transport or the handshake threw on the way out
      const ended = attempt.refusal ?? (signal.aborted && !isCancelled(err) ? new SshConnectError('cancelled', {}, state.stderrTail()) : err);
      if (state.attempt === attempt) this.fail(attempt, ended);
      throw ended;
    });
    attempt.done.catch(() => undefined);
    return attempt.id;
  }

  /** Settles with the attempt's outcome; undefined for an attempt that is no longer the host's. */
  outcome(attemptId: string): Promise<void> | undefined {
    return this.attemptById(attemptId)?.done;
  }

  /**
   * The reconnect loop's attempt: joins a connect attempt in flight, which only its own caller ends, else connects unwatched,
   * cancelled by signal until it settles. user: the user's Reconnect or Retry started it.
   */
  loopAttempt(hostId: string, signal: AbortSignal, force: boolean, user: boolean): LoopAttempt {
    const running = this.running(this.stateOf(hostId));
    if (running && !running.stage) {
      if (user) running.user = true;
      return { joined: true, outcome: running.done };
    }
    const attemptId = this.connect(hostId, false, { force, user });
    const cancel = (): void => this.cancel(attemptId);
    signal.addEventListener('abort', cancel, { once: true });
    return { joined: false, outcome: this.attemptById(attemptId)!.done.finally(() => signal.removeEventListener('abort', cancel)) };
  }

  /**
   * The transport Authorities runs for the host's authority: ssh for the host's current attempt, asked once more by an attempt
   * whose resume the daemon refused.
   */
  async transport(hostId: string): Promise<Duplex> {
    const host = this.host(hostId);
    const state = this.stateOf(hostId);
    const attempt = state.attempt;
    if (!attempt || attempt.step === 'connected' || attempt.step === 'failed' || !host) throw new Error(`No connection attempt for ${hostId} is waiting on its transport`);
    const common = { signal: attempt.controller.signal, userStarted: () => attempt.user, hooks: this.hooksOf(attempt), installFolderSettled: () => this.deps.installFolderSettled(hostId) };
    const starting = host.kind === 'wsl'
      ? this.deps.startWsl({ host, ...common })
      : host.kind === 'container'
        ? this.deps.startContainer({ host, ...common, hooks: { ...common.hooks, buildLog: (log) => this.buildLogChanged(attempt, log) }, watched: () => attempt.watched })
        : this.deps.startSsh({ host, ...common, savePlatform: (platform) => this.deps.savePlatform(hostId, platform) });
    const started = await starting.catch((err: unknown) => {
      const tail = isConnectError(err) ? err.stderrTail ?? '' : '';
      state.stderrTail = () => tail;
      throw err;
    });
    state.started = started;
    state.stderrTail = () => started.stderrTail();
    // the bridge's own refusal ends its stream with the failure, which the handshake reading it would report as its own
    started.stream.once('error', (err: unknown) => {
      if (isConnectError(err)) attempt.refusal = err;
    });
    // the bridge's end, a drop or a cancel during the handshake: ssh goes and its last stderr stays for Show log
    started.stream.once('close', () => {
      started.dispose();
      if (state.started === started) state.started = undefined;
    });
    // a cancel between the transport resolving and here reaches no listener
    if (attempt.controller.signal.aborted) {
      started.stream.destroy();
      throw new SshConnectError('cancelled', {}, started.stderrTail());
    }
    attempt.controller.signal.addEventListener('abort', () => started.stream.destroy(), { once: true });
    return started.stream;
  }

  /**
   * The user's answer to the prompt the attempt waits on; null cancels it. Answers to another prompt are ignored. remember
   * is refused unless the prompt offered it.
   */
  answer(attemptId: string, promptId: string, answer: string | null, remember: boolean): void {
    const attempt = this.attemptById(attemptId);
    const pending = attempt?.prompt;
    if (!attempt || pending?.id !== promptId) {
      this.deps.log('[remote] ignoring an answer to a prompt that is not waiting');
      return;
    }
    if (pending.prompt.kind === 'hostKey' && answer !== null && answer !== 'connect' && answer !== 'cancel') throw new Error('A host key is answered connect or cancel');
    if (remember && !(pending.prompt.kind === 'secret' && pending.prompt.offerRemember === true)) throw new Error('The prompt offers no Remember on this computer');
    attempt.prompt = undefined;
    this.deps.changed(attempt.hostId);
    pending.answer(answer === null ? undefined : { answer, remember });
  }

  /**
   * A fixed stage, which is no connect (the removal, Make private), over ssh, wsl.exe or a container's exec: ssh's questions
   * show as the host's attempt prompt while it runs, cancelling that attempt ends it, and the host's attempt is what it was
   * afterwards. A connect meanwhile is refused.
   */
  async withPrompts<T>(hostId: string, run: (prompt: SshAttemptHooks['prompt'], signal: AbortSignal) => Promise<T>): Promise<T> {
    const host = this.host(hostId);
    if (!host) throw new Error(`No saved host ${hostId}`);
    const state = this.stateOf(hostId);
    const previous = state.attempt;
    if (previous && previous.step !== 'connected' && previous.step !== 'failed') throw new Error(`An attempt to reach ${hostId} is running`);
    // only ssh signs in
    const step = host.kind === 'ssh' ? 'authenticating' : 'connecting';
    const attempt: Attempt = { id: randomUUID(), number: ++this.started, hostId, transport: host.kind, controller: new AbortController(), step, visited: [step], notices: [], watched: true, user: true, done: Promise.resolve(), stage: true };
    state.attempt = attempt;
    this.deps.changed(hostId);
    try {
      return await run(this.hooksOf(attempt).prompt, attempt.controller.signal);
    } finally {
      if (state.attempt === attempt) {
        if (previous) state.attempt = previous;
        else delete state.attempt;
        this.deps.changed(hostId);
      }
    }
  }

  /** Whether the connected attempt's container folder failed to open; a later opening clears it. Nothing for another attempt. */
  setFolderFailed(attemptId: string, failed: boolean): void {
    const attempt = this.attemptById(attemptId);
    if (attempt?.step !== 'connected' || (attempt.folderFailed === true) === failed) return;
    attempt.folderFailed = failed;
    this.deps.changed(attempt.hostId);
  }

  /** Ends the attempt: ssh is killed and the host stays offline. */
  cancel(attemptId: string): void {
    const attempt = this.attemptById(attemptId);
    if (attempt) this.end(attempt);
  }

  /**
   * Disconnect Host: the host's connect attempt in flight ends as a Cancel does; a fixed stage is its own. Settles once that
   * attempt settled, whatever its outcome (its own handlers report it), so a connect after it starts afresh, never joining it.
   */
  cancelHost(hostId: string): Promise<void> {
    const running = this.running(this.stateOf(hostId));
    if (!running || running.stage) return Promise.resolve();
    this.cancel(running.id);
    return running.done.then(() => undefined, () => undefined);
  }

  /** Forget host: its attempt in flight ends, nothing of the host stays (attempt, notices, stderr tail) and nothing connects it again. */
  forget(hostId: string): void {
    this.forgotten.add(hostId);
    const state = this.hosts.get(hostId);
    if (!state) return;
    this.hosts.delete(hostId);
    const attempt = state.attempt;
    // an attempt that is no longer the host's reports nothing when it settles
    delete state.attempt;
    if (attempt) {
      endBuildLog(attempt, false);
      this.end(attempt);
    }
    state.started?.dispose();
  }

  /** The Connect dialog shows (true) or no longer shows (false) the host's attempt. */
  watch(hostId: string, watched: boolean): void {
    const attempt = this.hosts.get(hostId)?.attempt;
    if (!attempt || attempt.watched === watched) return;
    attempt.watched = watched;
    this.deps.changed(hostId);
  }

  /** A user watches the host's attempt in flight in the Connect dialog. */
  isWatched(hostId: string): boolean {
    const state = this.hosts.get(hostId);
    return (state && this.running(state))?.watched === true;
  }

  /** The host's connect attempt in flight builds its container or runs stage 1 on the target. */
  staging(hostId: string): boolean {
    const state = this.hosts.get(hostId);
    const running = state && this.running(state);
    return running !== undefined && !running.stage && STAGE_STEPS.has(running.step);
  }

  /** The host's latest attempt as the timeline shows it. */
  attempt(hostId: string): ConnectStepEvent | undefined {
    const attempt = this.hosts.get(hostId)?.attempt;
    if (!attempt) return undefined;
    return {
      attemptId: attempt.id,
      hostId,
      transport: attempt.transport,
      step: attempt.step,
      visited: [...attempt.visited],
      ...(attempt.progress !== undefined ? { progress: attempt.progress } : {}),
      ...(attempt.prompt ? { prompt: { promptId: attempt.prompt.id, ...attempt.prompt.prompt } } : {}),
      ...(attempt.failure ? { failure: attempt.failure } : {}),
      ...(attempt.folderFailed === true ? { folderFailure: { code: 'containerFolderFailed', params: {} } } : {}),
      notices: [...attempt.notices],
      ...(attempt.buildLog ? { buildLog: attempt.buildLog } : {}),
    };
  }

  /** An attempt nobody watches waits on a prompt: the sign-in banner shows for the host. */
  signInNeeded(hostId: string): boolean {
    const attempt = this.hosts.get(hostId)?.attempt;
    return attempt?.prompt !== undefined && !attempt.watched;
  }

  /** The failure of the host's last attempt while it is the host's latest outcome. */
  failure(hostId: string): ConnectFailure | undefined {
    return this.hosts.get(hostId)?.attempt?.failure;
  }

  /** Another device removed the host's server (its control.removing event), until the next attempt starts. */
  markRemoved(hostId: string, by: string): void {
    this.stateOf(hostId).removedBy = by;
    this.deps.changed(hostId);
  }

  /** The host's server was removed, as the latest event or attempt found it; undefined once an attempt started after it. */
  removed(hostId: string): HostRemoved | undefined {
    const state = this.hosts.get(hostId);
    if (state?.removedBy !== undefined) return { by: state.removedBy };
    return state?.attempt?.failure?.code === 'serverRemoved' ? {} : undefined;
  }

  /** The host's last attempt stopped where only an attempt a user watches goes on (a container to build). */
  needsWatchedAttempt(hostId: string): boolean {
    return this.failure(hostId)?.code === 'containerNeedsBuild';
  }

  notices(hostId: string): readonly HostNotice[] {
    return this.hosts.get(hostId)?.attempt?.notices ?? [];
  }

  /** How many attempts this manager started, every host's and the fixed stages' counted; an attempt's number is at most this. */
  attemptsStarted(): number {
    return this.started;
  }

  /** A notice that no longer holds (linger enabled after the probe reported none) leaves the host's card. */
  dropNotice(hostId: string, code: HostNotice['code']): void {
    const attempt = this.hosts.get(hostId)?.attempt;
    if (!attempt) return;
    const kept = attempt.notices.filter((notice) => notice.code !== code);
    if (kept.length === attempt.notices.length) return;
    attempt.notices.splice(0, attempt.notices.length, ...kept);
    this.deps.changed(hostId);
  }

  /** The stderr tail of the host's latest transport that started or failed, '' when it wrote nothing; an attempt still starting leaves the one before it. */
  stderrTail(hostId: string): string {
    return this.hosts.get(hostId)?.stderrTail() ?? '';
  }

  /** Every attempt in flight ends; connections themselves close with Authorities. */
  dispose(): void {
    this.disposed = true;
    for (const state of this.hosts.values()) {
      if (state.attempt) {
        endBuildLog(state.attempt, true);
        this.cancel(state.attempt.id);
      }
      state.started?.dispose();
    }
  }

  private host(hostId: string): ReturnType<RemoteConnectionsDeps['host']> {
    if (this.forgotten.has(hostId)) throw new Error(`The host ${hostId} is being forgotten`);
    return this.deps.host(hostId);
  }

  /** Whether Forget host began on the host, whose record may still exist. */
  isForgotten(hostId: string): boolean {
    return this.forgotten.has(hostId);
  }

  private stateOf(hostId: string): HostState {
    let state = this.hosts.get(hostId);
    if (!state) {
      state = { stderrTail: () => '' };
      this.hosts.set(hostId, state);
    }
    return state;
  }

  private attemptById(attemptId: string): Attempt | undefined {
    return [...this.hosts.values()].find((state) => state.attempt?.id === attemptId)?.attempt;
  }

  // the host's attempt while it neither connected nor failed
  private running(state: HostState): Attempt | undefined {
    const attempt = state.attempt;
    return attempt && attempt.step !== 'connected' && attempt.step !== 'failed' ? attempt : undefined;
  }

  private end(attempt: Attempt): void {
    if (attempt.step === 'connected' || attempt.step === 'failed') return;
    attempt.controller.abort();
    attempt.prompt?.answer(undefined);
  }

  // The newest log goes on the attempt at once; its change is told at most once per BUILD_LOG_PUSH_MS.
  private buildLogChanged(attempt: Attempt, log: BuildLog): void {
    if (this.hosts.get(attempt.hostId)?.attempt !== attempt || attempt.step !== 'building') return;
    attempt.buildLog = log;
    attempt.logTimer ??= setTimeout(() => {
      attempt.logTimer = undefined;
      if (this.hosts.get(attempt.hostId)?.attempt === attempt) this.deps.changed(attempt.hostId);
    }, BUILD_LOG_PUSH_MS);
  }

  private fail(attempt: Attempt, err: unknown): void {
    endBuildLog(attempt, attempt.step === 'building');
    attempt.step = 'failed';
    attempt.prompt = undefined;
    attempt.progress = undefined;
    attempt.failure = failureOf(err);
    this.deps.log(`[remote] connecting to host ${attempt.hostId} failed: ${attempt.failure.code} ${JSON.stringify(attempt.failure.params)}`);
    this.deps.changed(attempt.hostId);
  }

  private hooksOf(attempt: Attempt): SshAttemptHooks {
    const live = (): boolean => this.hosts.get(attempt.hostId)?.attempt === attempt && attempt.step !== 'connected' && attempt.step !== 'failed';
    return {
      step: (step) => {
        if (!live() || attempt.step === step) return;
        // a container builds before anything connects, so its build is the timeline's first step
        if (step === 'building') attempt.visited.splice(0, attempt.visited.length);
        else endBuildLog(attempt, false);
        attempt.step = step;
        attempt.progress = undefined;
        if (!attempt.visited.includes(step)) attempt.visited.push(step);
        this.deps.changed(attempt.hostId);
      },
      progress: (fraction) => {
        if (!live() || !Number.isFinite(fraction)) return;
        attempt.progress = Math.min(1, Math.max(0, fraction));
        this.deps.changed(attempt.hostId);
      },
      prompt: (prompt, signal) => {
        if (!live() || attempt.controller.signal.aborted || signal.aborted) return Promise.resolve(undefined);
        // ssh asks one question at a time; a new one replaces an unanswered one, which is answered cancelled
        attempt.prompt?.answer(undefined);
        return new Promise<SshPromptAnswer | undefined>((resolve) => {
          const pending: PendingPrompt = { id: randomUUID(), prompt, answer: resolve };
          attempt.prompt = pending;
          // ssh withdrew the question (it exited, or the attempt was cancelled): the dialog stops showing it
          signal.addEventListener('abort', () => {
            if (attempt.prompt !== pending) return;
            attempt.prompt = undefined;
            resolve(undefined);
            this.deps.changed(attempt.hostId);
          }, { once: true });
          this.deps.changed(attempt.hostId);
        });
      },
      notice: (notice) => {
        if (!live()) return;
        // a low limit is shown once the target's watcher runs out for a project (watch-limit.ts), not at the probe
        if (notice.code === 'lowInotify') {
          this.deps.log(`[remote] host ${attempt.hostId}: fs.inotify.max_user_watches is ${notice.params['limit']}`);
          return;
        }
        // one per code, which also keys the card's list: a transport asked again (a refused resume) reports its notices again
        const shown = attempt.notices.findIndex((earlier) => earlier.code === notice.code);
        if (shown >= 0 && JSON.stringify(attempt.notices[shown]!.params) === JSON.stringify(notice.params)) return;
        if (shown >= 0) attempt.notices.splice(shown, 1, notice);
        else attempt.notices.push(notice);
        this.deps.changed(attempt.hostId);
      },
      keyRefused: (refused) => {
        if (live()) this.deps.keyRefused(attempt.hostId, refused, attempt.number);
      },
    };
  }
}

// The attempt's build log stops changing; no view shows it past the building step, except the failure of a build.
function endBuildLog(attempt: Attempt, keep: boolean): void {
  clearTimeout(attempt.logTimer);
  attempt.logTimer = undefined;
  if (!keep) attempt.buildLog = undefined;
}

/** The connection state a host shows: Authorities' state, except that a cancelled attempt leaves it offline. */
export function hostConnection(state: ProjectConnection, failure: ConnectFailure | undefined): ProjectConnection {
  return state === 'failed' && failure?.code === 'cancelled' ? 'offline' : state;
}
