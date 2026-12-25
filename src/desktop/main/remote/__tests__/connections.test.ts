import { PassThrough, type Duplex } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import type { SshPrompt, SshPromptAnswer } from '../../../preload/overlay-channels';
import { failureOf, hostConnection, RemoteConnections, type SshStartRequest, type SshStarted } from '../connections';
import type { SshHostRecord } from '../host-store';

const HOST: SshHostRecord = { id: 'h1', kind: 'ssh', destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1', recentFolders: [], settings: {} };

// The transport's error: a code from the failure list, its params and ssh's stderr tail, as SshConnectError carries them.
class TransportError extends Error {
  readonly code: string;
  readonly params: Record<string, string | number>;
  readonly stderrTail: string;

  constructor(code: string, params: Record<string, string | number>, stderrTail: string) {
    super(code);
    this.code = code;
    this.params = params;
    this.stderrTail = stderrTail;
  }
}

// A transport that behaves like startSshTransport: it reports steps, asks through the hooks, rejects cancelled once the
// signal aborts, and resolves a stream whose close ends ssh.
function harness(script: (request: SshStartRequest) => Promise<SshStarted>, handshake: (stream: Duplex) => Promise<void> = async () => undefined) {
  const changed = vi.fn();
  const keyRefused = vi.fn();
  let held: 'usable' | 'suspect' | undefined;
  let authorityConnect: Promise<void> | undefined;
  const connections: RemoteConnections = new RemoteConnections({
    host: (id) => (id === HOST.id ? HOST : undefined),
    startSsh: script,
    startWsl: () => Promise.reject(new Error('no wsl in this test')),
    startContainer: () => Promise.reject(new Error('no containers in this test')),
    savePlatform: vi.fn(async () => undefined),
    installFolderSettled: vi.fn(async () => undefined),
    // Authorities.connect: the transport, then the handshake, which this stand-in completes at once unless given one
    connect: (hostId) => {
      authorityConnect = connections.transport(hostId).then(handshake);
      return authorityConnect;
    },
    connection: () => held,
    changed,
    keyRefused,
    log: () => undefined,
  });
  return {
    connections,
    changed,
    keyRefused,
    settled: () => authorityConnect?.catch(() => undefined),
    setConnected: (value: boolean) => { held = value ? 'usable' : undefined; },
    setHeld: (value: 'usable' | 'suspect' | undefined) => { held = value; },
  };
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function started(): SshStarted & { stream: PassThrough; disposed: ReturnType<typeof vi.fn> } {
  const stream = new PassThrough();
  const disposed = vi.fn();
  return { stream, stderrTail: () => 'debug1: tail', dispose: disposed, disposed };
}

describe('RemoteConnections', () => {
  it('reports each step and the progress, then connected', async () => {
    const bridge = started();
    const { connections } = harness(async ({ hooks }) => {
      hooks.step('authenticating');
      hooks.step('checking');
      hooks.step('installing');
      hooks.progress(0.5);
      hooks.notice({ code: 'noLinger', params: { user: 'deploy' } });
      // the probe's low limit waits for the watcher to run out for a project
      hooks.notice({ code: 'lowInotify', params: { limit: 8192, suggested: 524288 } });
      hooks.step('starting');
      return bridge;
    });
    const attemptId = connections.connect('h1', true);
    await flush();
    const attempt = connections.attempt('h1')!;
    expect(attempt).toMatchObject({ attemptId, hostId: 'h1', step: 'connected', visited: ['connecting', 'authenticating', 'checking', 'installing', 'starting'], notices: [{ code: 'noLinger', params: { user: 'deploy' } }] });
    expect(attempt.progress).toBeUndefined();
    expect(connections.notices('h1')).toEqual([{ code: 'noLinger', params: { user: 'deploy' } }]);
  });

  it('keeps one notice per code, a later one replacing it', async () => {
    const { connections } = harness(async ({ hooks }) => {
      hooks.notice({ code: 'noLinger', params: { user: 'deploy' } });
      hooks.notice({ code: 'noLinger', params: { user: 'ops' } });
      hooks.notice({ code: 'noLinger', params: { user: 'ops' } });
      return started();
    });
    connections.connect('h1', false);
    await flush();
    expect(connections.notices('h1')).toEqual([{ code: 'noLinger', params: { user: 'ops' } }]);
  });

  it('hands the transport\'s verdict on Damocles\' key on with the attempt\'s number, and nothing once the attempt ended', async () => {
    let hooks: SshStartRequest['hooks'] | undefined;
    const { connections, keyRefused } = harness(async (request) => {
      hooks = request.hooks;
      request.hooks.keyRefused?.(true);
      return started();
    });
    expect(connections.attemptsStarted()).toBe(0);
    await connections.outcome(connections.connect('h1', false));
    expect(keyRefused).toHaveBeenCalledWith('h1', true, 1);
    hooks!.keyRefused?.(false);
    expect(keyRefused).toHaveBeenCalledOnce();
    await connections.outcome(connections.connect('h1', false));
    expect(keyRefused).toHaveBeenLastCalledWith('h1', true, 2);
    expect(connections.attemptsStarted()).toBe(2);
    expect(connections.notices('h1')).toEqual([]);
  });

  it('shares one attempt per host between callers', async () => {
    let starts = 0;
    let release!: (value: SshStarted) => void;
    const { connections } = harness(() => {
      starts += 1;
      return new Promise((resolve) => (release = resolve));
    });
    const first = connections.connect('h1', false);
    const second = connections.connect('h1', true);
    expect(second).toBe(first);
    await flush();
    release(started());
    await flush();
    expect(starts).toBe(1);
  });

  it('relays a prompt with its id, takes the answer, and holds an unwatched one behind the sign-in banner', async () => {
    const answers: Array<SshPromptAnswer | undefined> = [];
    const prompt: SshPrompt = { kind: 'hostKey', host: 'prod-1', keyType: 'ED25519', fingerprint: 'SHA256:abc' };
    const { connections } = harness(async ({ hooks }) => {
      answers.push(await hooks.prompt(prompt, new AbortController().signal));
      return started();
    });
    connections.connect('h1', false);
    await flush();
    const waiting = connections.attempt('h1')!;
    expect(waiting.prompt).toMatchObject({ kind: 'hostKey', fingerprint: 'SHA256:abc' });
    expect(connections.signInNeeded('h1')).toBe(true);
    // the banner's Sign in opens the dialog on it
    connections.watch('h1', true);
    expect(connections.signInNeeded('h1')).toBe(false);
    // an answer to another prompt is ignored, and a host key takes only connect or cancel
    connections.answer(waiting.attemptId, 'other', 'connect', false);
    expect(() => connections.answer(waiting.attemptId, waiting.prompt!.promptId, 'yes', false)).toThrow();
    // a prompt that offers no Remember on this computer refuses remember
    expect(() => connections.answer(waiting.attemptId, waiting.prompt!.promptId, 'connect', true)).toThrow('Remember');
    connections.answer(waiting.attemptId, waiting.prompt!.promptId, 'connect', false);
    await flush();
    expect(answers).toEqual([{ answer: 'connect', remember: false }]);
    expect(connections.attempt('h1')).toMatchObject({ step: 'connected' });
  });

  it('shows a removal stage\'s question as the host\'s prompt while it runs, refuses a connect meanwhile, and restores the attempt after', async () => {
    const { connections } = harness(async () => started());
    connections.connect('h1', true);
    await flush();
    const before = connections.attempt('h1');
    let answered: SshPromptAnswer | undefined;
    const stage = connections.withPrompts('h1', async (prompt, signal) => {
      answered = await prompt({ kind: 'secret', secretKind: 'password', text: "me@prod-1's password:" }, signal);
      return 'done';
    });
    await flush();
    const waiting = connections.attempt('h1')!;
    expect(waiting).toMatchObject({ step: 'authenticating', prompt: { kind: 'secret', secretKind: 'password' } });
    expect(() => connections.connect('h1', true)).toThrow('A stage runs on h1');
    connections.answer(waiting.attemptId, waiting.prompt!.promptId, 'secret', false);
    await expect(stage).resolves.toBe('done');
    expect(answered).toEqual({ answer: 'secret', remember: false });
    expect(connections.attempt('h1')).toEqual(before);
  });

  it('withdraws a prompt ssh stopped asking', async () => {
    const withdraw = new AbortController();
    const { connections } = harness(async ({ hooks }) => {
      const answer = hooks.prompt({ kind: 'secret', secretKind: 'password', text: 'Password:' }, withdraw.signal);
      withdraw.abort();
      expect(await answer).toBeUndefined();
      throw new TransportError('cancelled', {}, '');
    });
    connections.connect('h1', true);
    await flush();
    expect(connections.attempt('h1')?.prompt).toBeUndefined();
  });

  it('cancels through the signal, which kills ssh, and leaves the host offline rather than failed', async () => {
    let sshSignal: AbortSignal | undefined;
    const { connections, settled } = harness(({ signal, hooks }) => new Promise((_resolve, reject) => {
      sshSignal = signal;
      void hooks.prompt({ kind: 'secret', secretKind: 'passphrase', text: 'Enter passphrase' }, signal);
      signal.addEventListener('abort', () => reject(new TransportError('cancelled', {}, 'killed')));
    }));
    const attemptId = connections.connect('h1', true);
    await flush();
    connections.cancel(attemptId);
    // startSshTransport kills ssh on this signal
    expect(sshSignal?.aborted).toBe(true);
    await settled();
    await flush();
    const failure = connections.failure('h1');
    expect(failure).toEqual({ code: 'cancelled', params: {} });
    expect(hostConnection('failed', failure)).toBe('offline');
    expect(connections.stderrTail('h1')).toBe('killed');
  });

  it('cancels a transport that resolved after the cancel, ending its ssh, as offline', async () => {
    const bridge = started();
    let release!: () => void;
    const { connections, settled } = harness(() => new Promise((resolve) => {
      release = () => resolve(bridge);
    }));
    const attemptId = connections.connect('h1', true);
    await flush();
    // the transport resolves in the same turn as the cancel, before Authorities' continuation runs
    release();
    connections.cancel(attemptId);
    await settled();
    await flush();
    expect(connections.failure('h1')).toEqual({ code: 'cancelled', params: {} });
    expect(bridge.stream.destroyed).toBe(true);
    expect(bridge.disposed).toHaveBeenCalled();
  });

  it('keeps the transport\'s failure code and params, and the stderr tail for Show log', async () => {
    const { connections, settled } = harness(async () => {
      throw new TransportError('glibcTooOld', { found: '2.17', needed: '2.28' }, 'probe: glibc 2.17');
    });
    connections.connect('h1', true);
    await settled();
    await flush();
    expect(connections.attempt('h1')).toMatchObject({ step: 'failed', failure: { code: 'glibcTooOld', params: { found: '2.17', needed: '2.28' } } });
    expect(hostConnection('failed', connections.failure('h1'))).toBe('failed');
    expect(connections.stderrTail('h1')).toBe('probe: glibc 2.17');
    expect(failureOf(new Error('refused protocol 1'))).toEqual({ code: 'handshakeFailed', params: { reason: 'refused protocol 1' } });
  });

  it('fails with the bridge\'s own refusal, not with what the handshake made of its ended stream', async () => {
    const bridge = started();
    const { connections, settled } = harness(async () => bridge, (stream) => new Promise<void>((_resolve, reject) => {
      stream.once('error', () => reject(new Error('The connection closed before the daemon answered')));
    }));
    const attemptId = connections.connect('h1', false);
    await flush();
    bridge.stream.destroy(new TransportError('belowFloor', { floor: '3.9.0' }, ''));
    await settled();
    await expect(connections.outcome(attemptId)).rejects.toMatchObject({ code: 'belowFloor' });
    expect(connections.failure('h1')).toEqual({ code: 'belowFloor', params: { floor: '3.9.0' } });
  });

  it('ends ssh when the bridge\'s stream closes, and keeps its last stderr', async () => {
    const bridge = started();
    const { connections } = harness(async () => bridge);
    connections.connect('h1', true);
    await flush();
    bridge.stream.destroy();
    await flush();
    expect(bridge.disposed).toHaveBeenCalled();
    expect(connections.stderrTail('h1')).toBe('debug1: tail');
  });

  it('keeps each attempt\'s own stderr: one that failed without output leaves none of the attempt before it', async () => {
    const outcomes: Array<Error | SshStarted> = [new TransportError('refused', {}, 'connection refused'), new TransportError('glibcxxMissing', {}, ''), new TransportError('refused', {}, 'connection refused'), new Error('the package manifest is unreadable')];
    const { connections } = harness(async () => {
      const next = outcomes.shift()!;
      if (next instanceof Error) throw next;
      return next;
    });
    const stderr: string[] = [];
    while (outcomes.length > 0) {
      await connections.outcome(connections.connect('h1', false))!.catch(() => undefined);
      stderr.push(connections.stderrTail('h1'));
    }
    expect(stderr).toEqual(['connection refused', '', 'connection refused', '']);
    expect(connections.failure('h1')).toEqual({ code: 'handshakeFailed', params: { reason: 'the package manifest is unreadable' } });
  });

  it('never shows an older bridge\'s stderr, still open or closing late, once a newer attempt failed', async () => {
    const bridge = started();
    const outcomes = [Promise.resolve(bridge), Promise.reject(new TransportError('glibcxxMissing', {}, ''))];
    outcomes[1]!.catch(() => undefined);
    // the first attempt's handshake fails and leaves its stream open, as one held for a daemon of another protocol
    const { connections } = harness(() => outcomes.shift()!, () => Promise.reject(new Error('refused protocol 1')));
    await connections.outcome(connections.connect('h1', false))!.catch(() => undefined);
    expect(connections.stderrTail('h1')).toBe('debug1: tail');
    await connections.outcome(connections.connect('h1', false))!.catch(() => undefined);
    expect(connections.failure('h1')).toEqual({ code: 'glibcxxMissing', params: {} });
    expect(connections.stderrTail('h1')).toBe('');
    bridge.stream.destroy();
    await flush();
    expect(connections.stderrTail('h1')).toBe('');
  });

  it('keeps a dropped bridge\'s stderr while the next attempt runs, whose failure stands only until another attempt starts', async () => {
    const bridge = started();
    const settle: Array<(outcome: SshStarted | Error) => void> = [];
    const { connections } = harness(() => new Promise((resolve, reject) => settle.push((outcome) => (outcome instanceof Error ? reject(outcome) : resolve(outcome)))));
    const attempt = async (outcome: SshStarted | Error): Promise<void> => {
      const running = connections.outcome(connections.connect('h1', false))!;
      await flush();
      expect(connections.failure('h1')).toBeUndefined();
      settle.shift()!(outcome);
      await running.catch(() => undefined);
    };
    await attempt(bridge);
    expect(connections.failure('h1')).toBeUndefined();
    bridge.stream.destroy();
    await flush();
    connections.connect('h1', false);
    await flush();
    expect(connections.stderrTail('h1')).toBe('debug1: tail');
    settle.shift()!(new TransportError('timedOut', {}, 'timed out'));
    await flush();
    expect(connections.failure('h1')).toEqual({ code: 'timedOut', params: {} });
    expect(connections.stderrTail('h1')).toBe('timed out');
    await attempt(started());
    expect(connections.failure('h1')).toBeUndefined();
  });

  it('refuses a host the store does not hold, and a transport with no attempt waiting', async () => {
    const { connections } = harness(async () => started());
    expect(() => connections.connect('nope', true)).toThrow();
    await expect(connections.transport('h1')).rejects.toThrow();
  });
});

describe('RemoteConnections joining a live connection', () => {
  it('joins the connected attempt while the connection is up, and starts a new one once it dropped', async () => {
    let starts = 0;
    const { connections, setConnected } = harness(async () => {
      starts += 1;
      return started();
    });
    const first = connections.connect('h1', false);
    await flush();
    setConnected(true);
    expect(connections.connect('h1', false)).toBe(first);
    expect(starts).toBe(1);
    setConnected(false);
    expect(connections.connect('h1', false)).not.toBe(first);
    await flush();
    expect(starts).toBe(2);
  });

  // the Connect dialog shows only main's step for the attempt a start returned, so a start that joins must send it
  it('tells the attempt as it stands whenever a watched connect joins it, running or connected, and an unwatched join tells nothing', async () => {
    let release!: (value: SshStarted) => void;
    const { connections, changed, setConnected } = harness(() => new Promise((resolve) => (release = resolve)));
    const attemptId = connections.connect('h1', true);
    await flush();
    changed.mockClear();
    expect(connections.connect('h1', true)).toBe(attemptId);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(connections.connect('h1', false)).toBe(attemptId);
    expect(changed).toHaveBeenCalledTimes(1);
    release(started());
    await flush();
    setConnected(true);
    changed.mockClear();
    expect(connections.connect('h1', false)).toBe(attemptId);
    expect(changed).not.toHaveBeenCalled();
    expect(connections.connect('h1', true)).toBe(attemptId);
    expect(changed.mock.calls).toEqual([['h1']]);
    expect(connections.attempt('h1')).toMatchObject({ attemptId, step: 'connected' });
  });

  it('marks a connected attempt whose container folder did not open, until an opening clears it, and no other attempt', async () => {
    const { connections, changed } = harness(async () => started());
    const attemptId = connections.connect('h1', true);
    connections.setFolderFailed(attemptId, true);
    // still connecting: nothing to mark
    expect(connections.attempt('h1')).not.toHaveProperty('folderFailure');
    await flush();
    changed.mockClear();
    connections.setFolderFailed(attemptId, true);
    expect(connections.attempt('h1')).toMatchObject({ step: 'connected', folderFailure: { code: 'containerFolderFailed', params: {} } });
    expect(connections.attempt('h1')).not.toHaveProperty('failure');
    connections.setFolderFailed(attemptId, false);
    expect(connections.attempt('h1')).not.toHaveProperty('folderFailure');
    expect(changed).toHaveBeenCalledTimes(2);
    connections.setFolderFailed('another', true);
    expect(changed).toHaveBeenCalledTimes(2);
  });
});

describe('RemoteConnections with a suspect connection', () => {
  it('joins it, since only the keepalive timeout decides a drop, unless the caller forces a reconnect', async () => {
    let starts = 0;
    const { connections, setHeld } = harness(async () => {
      starts += 1;
      return started();
    });
    const first = connections.connect('h1', false);
    await flush();
    setHeld('suspect');
    expect(connections.connect('h1', false)).toBe(first);
    expect(connections.connect('h1', true)).toBe(first);
    expect(starts).toBe(1);
    expect(connections.connect('h1', false, { force: true })).not.toBe(first);
    await flush();
    expect(starts).toBe(2);
  });
});

describe('RemoteConnections ended by the user', () => {
  it('reports cancelled once its signal aborted, whatever the handshake threw on the way out', async () => {
    const bridge = started();
    let failHandshake!: (err: Error) => void;
    const { connections, settled } = harness(async () => bridge, () => new Promise((_resolve, reject) => (failHandshake = reject)));
    const attemptId = connections.connect('h1', true);
    await flush();
    const outcome = connections.outcome(attemptId)!;
    connections.cancel(attemptId);
    // the cancel destroyed the stream under the resume's hello
    failHandshake(new Error('The connection closed: the transport closed'));
    await settled();
    await expect(outcome).rejects.toMatchObject({ code: 'cancelled' });
    expect(connections.failure('h1')).toEqual({ code: 'cancelled', params: {} });
    expect(hostConnection('failed', connections.failure('h1'))).toBe('offline');
  });

  it('ends as cancelled, never connected, when the cancel comes while the attached host\'s old key lines still go', async () => {
    let removed!: () => void;
    const { connections } = harness(async () => started(), () => new Promise<void>((resolve) => (removed = resolve)));
    const attemptId = connections.connect('h1', true);
    const outcome = connections.outcome(attemptId)!;
    await flush();
    connections.cancel(attemptId);
    removed();
    await expect(outcome).rejects.toMatchObject({ code: 'cancelled' });
    expect(connections.attempt('h1')).toMatchObject({ attemptId, step: 'failed' });
    expect(connections.failure('h1')).toEqual({ code: 'cancelled', params: {} });
    expect(hostConnection('failed', connections.failure('h1'))).toBe('offline');
  });

  it('cancelHost ends a connect attempt, as Disconnect Host does, and leaves a removal stage alone', async () => {
    let sshSignal: AbortSignal | undefined;
    const { connections, settled } = harness(({ signal }) => {
      sshSignal = signal;
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new TransportError('cancelled', {}, ''))));
    });
    connections.connect('h1', false);
    await flush();
    connections.cancelHost('h1');
    expect(sshSignal?.aborted).toBe(true);
    await settled();
    await flush();
    let stageSignal: AbortSignal | undefined;
    void connections.withPrompts('h1', async (_prompt, signal) => {
      stageSignal = signal;
      return new Promise(() => undefined);
    });
    connections.cancelHost('h1');
    expect(stageSignal?.aborted).toBe(false);
  });

  // a fresh reconnect (a Forward SSH agent change) must not join the attempt it just cancelled, or the loop stops with it
  it('cancelHost settles only once the cancelled attempt did, so a loop attempt after it starts afresh', async () => {
    let starts = 0;
    const { connections } = harness(({ signal }) => {
      starts++;
      // ssh takes a moment to exit after the abort
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => setTimeout(() => reject(new TransportError('cancelled', {}, '')), 20)));
    });
    connections.connect('h1', false);
    await flush();
    await connections.cancelHost('h1');
    const attempt = connections.loopAttempt('h1', new AbortController().signal, true, false);
    expect(attempt.joined).toBe(false);
    await flush();
    expect(starts).toBe(2);
  });

  it('forget ends the host\'s attempt and keeps nothing of it', async () => {
    let sshSignal: AbortSignal | undefined;
    const { connections, changed } = harness(({ signal, hooks }) => {
      sshSignal = signal;
      hooks.notice({ code: 'noLinger', params: { user: 'deploy' } });
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new TransportError('cancelled', {}, 'killed'))));
    });
    connections.connect('h1', false);
    await flush();
    expect(connections.notices('h1')).toHaveLength(1);
    connections.forget('h1');
    expect(sshSignal?.aborted).toBe(true);
    changed.mockClear();
    await flush();
    expect(connections.attempt('h1')).toBeUndefined();
    expect(connections.notices('h1')).toEqual([]);
    expect(connections.stderrTail('h1')).toBe('');
    // the cancelled attempt settles without reporting for the forgotten host
    expect(changed).not.toHaveBeenCalled();
  });

  it('starts no attempt or ssh call for a host once its forget began, while its record still exists', async () => {
    let starts = 0;
    const { connections } = harness(() => {
      starts += 1;
      return new Promise(() => undefined);
    });
    connections.forget('h1');
    expect(() => connections.connect('h1', false, { user: true })).toThrow('h1 is being forgotten');
    await expect(connections.withPrompts('h1', async () => 'ran')).rejects.toThrow('h1 is being forgotten');
    await flush();
    expect(starts).toBe(0);
    expect(connections.attempt('h1')).toBeUndefined();
  });
});

describe('RemoteConnections and the reconnect loop', () => {
  it('joins an attempt the loop did not start, which the loop\'s signal never cancels', async () => {
    let sshSignal: AbortSignal | undefined;
    let release!: (value: SshStarted) => void;
    const { connections } = harness(({ signal }) => {
      sshSignal = signal;
      return new Promise((resolve) => (release = resolve));
    });
    const watchedId = connections.connect('h1', true);
    await flush();
    const loop = new AbortController();
    const attempt = connections.loopAttempt('h1', loop.signal, false, false);
    expect(attempt.joined).toBe(true);
    loop.abort();
    expect(sshSignal?.aborted).toBe(false);
    release(started());
    await expect(attempt.outcome).resolves.toBeUndefined();
    expect(connections.attempt('h1')).toMatchObject({ attemptId: watchedId, step: 'connected' });
  });

  it('starts its own attempt unwatched, which its signal cancels until it settles', async () => {
    const signals: AbortSignal[] = [];
    const { connections } = harness(({ signal }) => {
      signals.push(signal);
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new TransportError('cancelled', {}, ''))));
    });
    const loop = new AbortController();
    const attempt = connections.loopAttempt('h1', loop.signal, false, false);
    expect(attempt.joined).toBe(false);
    await flush();
    expect(connections.isWatched('h1')).toBe(false);
    loop.abort();
    expect(signals[0]!.aborted).toBe(true);
    await expect(attempt.outcome).rejects.toMatchObject({ code: 'cancelled' });

    const removed = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
    const next = new AbortController();
    const second = connections.loopAttempt('h1', next.signal, false, false);
    await flush();
    connections.cancel(connections.attempt('h1')!.attemptId);
    await second.outcome.catch(() => undefined);
    expect(removed.mock.contexts).toContain(next.signal);
    removed.mockRestore();
  });

  it('starts an attempt as automatic unless the user started it, and a user joining an automatic one before its transport makes it the user\'s', async () => {
    const users: boolean[] = [];
    // read once ssh is up, as the transport builds stage 1
    const { connections, setConnected } = harness(async ({ userStarted }) => {
      await flush();
      users.push(userStarted());
      return started();
    });
    connections.connect('h1', false);
    await flush();
    await flush();
    setConnected(false);
    connections.connect('h1', true, { user: true });
    await flush();
    await flush();
    setConnected(false);
    await connections.loopAttempt('h1', new AbortController().signal, false, false).outcome;
    setConnected(false);
    await connections.loopAttempt('h1', new AbortController().signal, true, true).outcome;
    setConnected(false);
    connections.connect('h1', false);
    connections.connect('h1', true, { user: true });
    await flush();
    await flush();
    expect(users).toEqual([false, true, false, true, true]);
  });

  it('shows the host removed by another device, or as an automatic attempt found it, until the next attempt starts', async () => {
    const { connections, changed, setConnected } = harness(async ({ userStarted }) => {
      if (!userStarted()) throw new TransportError('serverRemoved', {}, '');
      return started();
    });
    connections.markRemoved('h1', 'DESKTOP-A');
    expect(connections.removed('h1')).toEqual({ by: 'DESKTOP-A' });
    expect(changed).toHaveBeenCalledWith('h1');
    await connections.loopAttempt('h1', new AbortController().signal, false, false).outcome.catch(() => undefined);
    expect(connections.removed('h1')).toEqual({});
    connections.connect('h1', true, { user: true });
    expect(connections.removed('h1')).toBeUndefined();
    await flush();
    setConnected(true);
    expect(connections.attempt('h1')).toMatchObject({ step: 'connected' });
  });

  it('tells the loop when a user watches the attempt and when stage 1 runs on the target', async () => {
    let report!: SshStartRequest['hooks'];
    const { connections } = harness(({ hooks }) => {
      report = hooks;
      return new Promise(() => undefined);
    });
    connections.connect('h1', false);
    await flush();
    report.step('authenticating');
    expect(connections.staging('h1')).toBe(false);
    report.step('checking');
    expect(connections.staging('h1')).toBe(true);
    report.step('installing');
    report.progress(0.4);
    expect(connections.staging('h1')).toBe(true);
    expect(connections.isWatched('h1')).toBe(false);
    connections.watch('h1', true);
    expect(connections.isWatched('h1')).toBe(true);
  });
});

describe('the changed host key command', () => {
  it('puts one quoted command in the failure the dialog shows and copies', () => {
    expect(failureOf(new TransportError('hostKeyChanged', { host: '[127.0.0.1]:59225' }, ''))).toEqual({ code: 'hostKeyChanged', params: { host: '[127.0.0.1]:59225', command: 'ssh-keygen -R "[127.0.0.1]:59225"' } });
    expect(failureOf(new TransportError('hostKeyChanged', { host: 'prod-1.example.com' }, '')).params['command']).toBe('ssh-keygen -R prod-1.example.com');
    expect(failureOf(new TransportError('hostKeyChanged', {}, ''))).toEqual({ code: 'hostKeyChanged', params: {} });
  });
});
