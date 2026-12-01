// The token broker: sign-ins are the client's, so a daemon's core gives pi this CredentialStore, which asks the turn's
// pinned client for a credential and keeps it in memory only. A refresh token never reaches it.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Credential, CredentialInfo, CredentialStore } from '@earendil-works/pi-ai';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import type { Disposable } from '../../platform/disposable';
import type { RemoteHost } from '../../platform/remote-host';
import { brokerEnvOf, CREDENTIAL_CLIENT_ABSENT, MAX_BROKER_EXPIRES_IN_MS, planModelIdsOf, type BrokerAnswer, type ClientPending, type HeldAuth, type HeldAuthEntry } from '../../shared/remote-user';
import { clientCredentialProviders, clientEntryServes, clientPending, credentialOwner, onPinReleased, pinnedClients, repin, runInTurnPin, runPin, settlePinnedUser, type ClientPin, type SignInPrompts } from '../client-snapshots';
import { DAMOCLES_CREDENTIAL_SOURCE_ENTRY } from './session-store/constants';
import { l } from '../l10n';
import { LocalizedError, type LocalizedText } from '../../shared/localized-text';
import { log } from '../logger';

// pi's minimum OAuth validity (pi-ai auth/resolve.js DEFAULT_OAUTH_MINIMUM_VALIDITY_MS)
export const MIN_VALIDITY_MS: number = 5 * 60 * 1000;
// the key of a status-only API key credential: says a key is stored, and a provider refuses it if it is ever sent
export const STATUS_ONLY_KEY = 'damocles-status-only';

interface Cached {
  // undefined: the client has no credential for the provider, so pi falls back to the target's own
  readonly credential: Credential | undefined;
}

const deviceAnswers = new AsyncLocalStorage<{ device: boolean }>();

/** Runs `resolve` and tells whether a broker read or refresh inside it was answered with a device's credential. */
export async function resolvedWithDeviceCredential<T>(resolve: () => Promise<T>): Promise<{ value: T; device: boolean }> {
  const record = { device: false };
  const value = await deviceAnswers.run(record, resolve);
  return { value, device: record.device };
}

function answered(credential: Credential | undefined): Credential | undefined {
  const record = deviceAnswers.getStore();
  if (record !== undefined && credential !== undefined) record.device = true;
  return credential;
}

export interface BrokerDeps {
  readonly remote: RemoteHost;
  // clientId's clientAuth changed a provider's entry, called after the broker dropped what it cached for that provider
  readonly credentialsChanged: (clientId: string) => void;
  /**
   * The digest of the definition a client relays for a `direct` registration of the id it holds, whose header values an
   * answer carries by index; undefined for any other id.
   */
  readonly relayedDigest?: (clientId: string, providerId: string) => string | undefined;
  readonly now?: () => number;
}

/** The env name prefix of a relayed definition's header value in a broker answer (`DAMOCLES_H_<n>`), which a relayed stream never passes on. */
export const RELAYED_HEADER_ENV_PREFIX = 'DAMOCLES_H_';
/** The env variable of a credential that names the definition version its header values were resolved for (`forDigest`). */
export const RELAYED_DIGEST_ENV: string = `${RELAYED_HEADER_ENV_PREFIX}DIGEST`;

const cacheKey = (clientId: string, provider: string): string => `${clientId}\n${provider}`;

const brokerStopped = (provider: string): LocalizedError =>
  new LocalizedError(l('Damocles stopped on this host, so it has no sign-in for {0}.', provider), { cause: 'credential' });

/** The refusal of a request whose relayed definition's header values were resolved for another version of it than this host's. */
export function relayedVersionChanged(providerId: string): LocalizedError {
  return new LocalizedError(l('{0} changed on the computer that started this chat, and this host does not have that change yet, so the request was not sent. Try again in a moment.', providerId), { cause: 'credential' });
}

/** An answer as the credential pi reads; expires is set after the extras, on this host's clock. */
export function credentialOf(answer: BrokerAnswer, now: number): Credential | undefined {
  if (answer.type === 'none') return undefined;
  if (answer.type === 'api_key') {
    // only forDigest names the version, never a variable of the answer's own env
    const { [RELAYED_DIGEST_ENV]: _named, ...env }: Record<string, string> = { ...answer.env };
    if (answer.forDigest !== undefined) env[RELAYED_DIGEST_ENV] = answer.forDigest;
    return { type: 'api_key', key: answer.key, ...(Object.keys(env).length > 0 ? { env } : {}) };
  }
  const { type: _type, expiresIn, ...extras } = answer;
  return { ...extras, type: 'oauth', refresh: '', access: answer.access, expires: now + expiresIn };
}

/**
 * Pins each run the session starts outside every pin (a cancel note or an extension's triggerTurn on an idle session) as a
 * turn of the client acting at its start, and holds the turn's pin while a run started inside it (a subagent's) runs: pi
 * starts every run in prompt or sendCustomMessage, and a run outside a pin would read no device's credential.
 */
export function pinRunStarts(session: AgentSession, remote: RemoteHost, run: string, signIn: SignInPrompts): void {
  const prompt = session.prompt.bind(session);
  const sendCustomMessage = session.sendCustomMessage.bind(session);
  const pinned = (start: () => Promise<void>): Promise<void> => runInTurnPin(remote, run, start, signIn);
  session.prompt = (text, options) => pinned(() => prompt(text, options));
  session.sendCustomMessage = (message, options) => pinned(() => sendCustomMessage(message, options));
}

/** A clientAuth entry as a credential with no secret, for pi's model filters: a sign-in with its plan, a placeholder key, or none. */
export function statusCredentialOf(entry: HeldAuthEntry | undefined): Credential | undefined {
  if (entry?.type === 'oauth') {
    const plan = entry.availableModelIds ? { availableModelIds: [...entry.availableModelIds] } : {};
    return { type: 'oauth', access: '', refresh: '', expires: entry.expires ?? 0, ...plan };
  }
  if (entry?.hasKey) return { type: 'api_key', key: STATUS_ONLY_KEY };
  return undefined;
}

/**
 * Records at each run's start and each reply's, inside its pin, the providers its client holds a credential for, whenever
 * that set differs from the one this session last recorded: spend on any other provider used the host's own credential. A
 * reply follows its request's credential read, so a turn Continue with my sign-in moved to another device records that
 * device's set before the reply it billed.
 */
export function recordCredentialSources(session: AgentSession, remote: RemoteHost): void {
  let recorded: string | undefined;
  session.subscribe((event) => {
    if (event.type !== 'agent_start' && !(event.type === 'message_start' && event.message.role === 'assistant')) return;
    // a set not known yet is no set: the next run or reply after it is known records it
    if (clientPending(remote) !== undefined) return;
    const clientProviders = clientCredentialProviders(remote);
    const key = clientProviders.join('\n');
    if (key === recorded) return;
    session.sessionManager.appendCustomEntry(DAMOCLES_CREDENTIAL_SOURCE_ENTRY, { clientProviders });
    recorded = key;
  });
}

const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === 'string');

/**
 * This computer's stored OAuth credential as a broker answer: the access token, its validity as expiresIn (clamped to
 * MAX_BROKER_EXPIRES_IN_MS, since OpenRouter's never expires), and only the named non-secret extras; never the refresh token.
 */
export function oauthAnswerOf(stored: Record<string, unknown>, now: number): BrokerAnswer {
  const { access, expires } = stored;
  if (typeof access !== 'string' || access === '' || typeof expires !== 'number') throw new Error('The stored OAuth credential has no access token or expiry');
  const plan = planModelIdsOf(stored['availableModelIds']);
  return {
    type: 'oauth',
    access,
    expiresIn: Math.min(Math.max(Math.floor(expires - now), 0), MAX_BROKER_EXPIRES_IN_MS),
    refresh: '',
    ...(typeof stored['clientId'] === 'string' ? { clientId: stored['clientId'] } : {}),
    ...(isStrings(stored['scopes']) ? { scopes: stored['scopes'] } : {}),
    ...(typeof stored['enterpriseUrl'] === 'string' ? { enterpriseUrl: stored['enterpriseUrl'] } : {}),
    ...(typeof stored['accountId'] === 'string' ? { accountId: stored['accountId'] } : {}),
    ...(plan ? { availableModelIds: plan } : {}),
  };
}

/** The refusal of a credential for a run whose device is not attached, and of pi's auth check under a pin that names no device. */
export function clientNotConnected(providerId: string): LocalizedError {
  return new LocalizedError(l('The computer that started this chat is not connected, so this host has no sign-in for {0}. Reconnect from that computer to continue.', providerId), { cause: 'credential' });
}

/** Why a run has no credential for providerId while its device's sign-ins or user rules are not known yet. */
export function clientPendingText(reason: ClientPending, providerId: string): LocalizedText {
  switch (reason) {
    case 'reading':
      return l('Damocles is still reading the sign-ins and settings of the computer that started this chat, so this host has no sign-in for {0} yet.', providerId);
    case 'engineStopped':
      return l('The engine on the computer that started this chat is stopped, so this host has no sign-in for {0}. Restart the engine on that computer to continue.', providerId);
    case 'readFailed':
      return l('Damocles could not read the sign-ins and settings of the computer that started this chat, so this host has no sign-in for {0}. Restart the engine on that computer to continue.', providerId);
  }
}

/** The refusal of a credential, and of pi's auth check, while the device's sign-ins or user rules are not known yet. */
export function clientPendingError(providerId: string, reason: ClientPending): LocalizedError {
  return new LocalizedError(clientPendingText(reason, providerId), { cause: 'credential' });
}

/**
 * The API key answer for the credential pi's request auth reads (its runtime key, else the stored credential): the key with
 * that credential's own env, or undefined for any other credential, a key-less one (a Bedrock AWS profile or credential
 * chain) included, since a machine-local reference never crosses machines.
 */
export function apiKeyAnswerOf(credential: Credential | undefined): (BrokerAnswer & { readonly type: 'api_key' }) | undefined {
  if (credential?.type !== 'api_key' || !credential.key) return undefined;
  const env = brokerEnvOf(credential.env);
  return env ? { type: 'api_key', key: credential.key, env } : { type: 'api_key', key: credential.key };
}

// an OAuth entry's expiry is stamped as its snapshot arrives, so a delta may count an unchanged one as changed
function changedProviders(before: HeldAuth | undefined, after: HeldAuth | undefined): string[] {
  const names = new Set([...Object.keys(before?.providers ?? {}), ...Object.keys(after?.providers ?? {})]);
  return [...names].filter((name) => JSON.stringify(before?.providers[name]) !== JSON.stringify(after?.providers[name]));
}

// the daemon's answer for a client with no live connection
class ClientAbsent extends Error {}

interface Waiter {
  readonly resolve: (cached: Cached) => void;
  readonly reject: (err: unknown) => void;
  // removes its listener from the run's signal
  readonly unlisten: () => void;
}

/** The runs of one turn pin waiting for one provider's credential, behind one Sign-in needed prompt. */
interface SignInWait {
  readonly pin: ClientPin;
  readonly provider: string;
  readonly signIn: SignInPrompts;
  readonly waiters: Set<Waiter>;
  prompt: Disposable | undefined;
  // the prompt says the device's sign-ins are not known yet, and why
  reason: ClientPending | undefined;
  asking: boolean;
  again: boolean;
}

export class BrokeredCredentialStore implements CredentialStore, Disposable {
  private readonly cache = new Map<string, Cached>();
  private readonly asking = new Map<string, Promise<Cached>>();
  // bumped by each clientAuth delta that changes the provider, each push and each eviction, so an answer asked for before it is never cached
  private readonly generations = new Map<string, number>();
  // each client's clientAuth as last seen with a value
  private readonly lastAuth = new Map<string, HeldAuth>();
  // the providers each turn's or sub-call's run read through the cache, by run label
  private readonly used = new Map<string, Set<string>>();
  // the clients a clientAuth delta marked detached, until one marks them attached again
  private readonly away = new Set<string>();
  private readonly waits = new Set<SignInWait>();
  private readonly subscriptions: Disposable[];
  private readonly now: () => number;
  private readonly deps: BrokerDeps;
  // an answer that arrives after dispose is returned to its asker but never held, and a turn's read after it asks no device
  private disposed = false;

  constructor(deps: BrokerDeps) {
    this.deps = deps;
    this.now = deps.now ?? Date.now;
    const clients = deps.remote.clients;
    this.subscriptions = [
      clients.onDidChange((change) => {
        if (change.clientId === undefined) return;
        const clientId = change.clientId;
        // a turn pinned while that device's user rules were pending goes on once they are known
        if (change.topic === 'clientUser') {
          for (const wait of this.waits) if (wait.pin.clientId === clientId && wait.reason !== undefined) this.askAgain(wait);
          return;
        }
        if (change.topic !== 'clientAuth') return;
        if (!clients.attached(clientId)) {
          this.away.add(clientId);
          this.evictUnpinned(clientId);
          return;
        }
        // an ask made while the device was away answers absent, so the re-asks below never join one
        if (this.away.delete(clientId)) this.forgetAsks(clientId);
        const after = clients.auth(clientId);
        const before = this.lastAuth.get(clientId) ?? (change.before as HeldAuth | undefined);
        const providers = changedProviders(before, after);
        if (after !== undefined) this.lastAuth.set(clientId, after);
        for (const provider of providers) this.forget(cacheKey(clientId, provider));
        // sign-ins that turn known (or pending) change every account read, also when they name no provider
        if (providers.length > 0 || before?.pending !== after?.pending) deps.credentialsChanged(clientId);
        // the device a waiting turn is pinned to is back
        for (const wait of this.waits) if (wait.pin.clientId === clientId) this.askAgain(wait);
      }),
      onPinReleased((pin) => {
        if (pin.clientId !== undefined) this.evictUnpinned(pin.clientId);
      }),
    ];
  }

  async read(providerId: string, options?: { readonly signal?: AbortSignal }): Promise<Credential | undefined> {
    return answered((await this.serve(providerId, false, options?.signal)).credential);
  }

  // outside a run it lists no device's, as a status read answers
  async list(): Promise<readonly CredentialInfo[]> {
    const clientId = runPin()?.clientId;
    const auth = clientId === undefined ? undefined : this.deps.remote.clients.auth(clientId);
    return Object.entries(auth?.providers ?? {}).flatMap(([providerId, entry]) => {
      const credential = clientId !== undefined && clientEntryServes(clientId, providerId) ? statusCredentialOf(entry) : undefined;
      return credential ? [{ providerId, type: credential.type }] : [];
    });
  }

  // pi's refresh path: fn would refresh with the empty refresh token, so the broker asks the client instead and never calls it
  async modify(providerId: string, _fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: { readonly signal?: AbortSignal }): Promise<Credential | undefined> {
    return answered((await this.serve(providerId, true, options?.signal)).credential);
  }

  delete(providerId: string): Promise<void> {
    log('[credential-broker] refused pi\'s delete of %s: sign-ins change only on the client', providerId);
    return Promise.reject(new LocalizedError(l('Sign-ins change only in the User tab on your computer, so {0} was not signed out on this host.', providerId)));
  }

  /** An access token a client pushed for itself (Keep running): lands only in that client's entry and resumes only its own turns' waits. */
  push(clientId: string, providerId: string, answer: BrokerAnswer & { readonly type: 'oauth' }): void {
    if (this.disposed) throw new Error('The token broker has stopped');
    const key = cacheKey(clientId, providerId);
    this.forget(key);
    this.cache.set(key, { credential: credentialOf(answer, this.now()) });
    log('[credential-broker] %s: %s pushed an access token', providerId, clientId);
    for (const wait of this.waits) if (wait.pin.clientId === clientId && wait.provider === providerId) this.askAgain(wait);
    // a detached device's token stays only while a turn is pinned to it
    this.evictUnpinned(clientId);
  }

  /** Every client's cached credential for the provider goes, and an answer in flight is not kept: its definition changed. */
  forgetProvider(providerId: string): void {
    for (const key of new Set([...this.cache.keys(), ...this.asking.keys()])) if (key.slice(key.indexOf('\n') + 1) === providerId) this.forget(key);
  }

  dispose(): void {
    this.disposed = true;
    for (const subscription of this.subscriptions) subscription.dispose();
    for (const wait of [...this.waits]) this.settle(wait, (waiter) => waiter.reject(brokerStopped(wait.provider)));
    for (const held of [this.cache, this.asking, this.generations, this.lastAuth, this.used, this.away]) held.clear();
  }

  private valid(cached: Cached | undefined): cached is Cached {
    if (cached === undefined) return false;
    const credential = cached.credential;
    return credential?.type !== 'oauth' || credential.expires > this.now() + MIN_VALIDITY_MS;
  }

  private async serve(providerId: string, refresh: boolean, signal: AbortSignal | undefined): Promise<Cached> {
    const pin = runPin();
    // pi's status reads run outside a run and answer as no device, so its availability snapshot holds only the host's own credentials
    if (pin === undefined) return { credential: undefined };
    if (this.disposed) throw brokerStopped(providerId);
    if (pin.run !== undefined && !this.used.get(pin.run)?.has(providerId)) {
      const used = this.used.get(pin.run) ?? new Set<string>();
      used.add(providerId);
      this.used.set(pin.run, used);
      this.deps.remote.runProviders(pin.run, [...used]);
    }
    settlePinnedUser(this.deps.remote, pin);
    const owner = credentialOwner(this.deps.remote, providerId, pin);
    if (owner.kind === 'noDevice') throw this.absent(providerId, pin.kind);
    // never the host's own in its place: a turn waits until they are known, a sub-call fails
    if (owner.kind === 'pending') {
      if (pin.kind !== 'turn' || pin.signIn === undefined) throw this.pending(providerId, owner.reason);
      return this.waitForSignIn(pin, pin.signIn, providerId, signal);
    }
    // a relayed id the client holds no registration of here (the host's own, another device's): its credential never goes there
    if (!clientEntryServes(owner.clientId, providerId)) return { credential: undefined };
    try {
      return await this.fetchBound(owner.clientId, providerId, refresh);
    } catch (err) {
      if (!(err instanceof ClientAbsent)) throw err;
      // the device's last clientAuth holds nothing for the provider, so pi uses the target's own, as it would with the device attached
      if (credentialOwner(this.deps.remote, providerId, pin).kind === 'host') return { credential: undefined };
      if (pin.kind !== 'turn' || pin.signIn === undefined) throw this.absent(providerId, pin.kind);
      return this.waitForSignIn(pin, pin.signIn, providerId, signal);
    }
  }

  /**
   * `fetch`, bound to the version of a relayed definition the client's registration holds now: an answer resolved for another
   * version is dropped and asked once more, and a second one of another version fails the read, so no header value is read
   * by an index of another version.
   */
  private async fetchBound(clientId: string, providerId: string, refresh: boolean): Promise<Cached> {
    const first = await this.fetch(clientId, providerId, refresh);
    if (this.boundToCurrent(clientId, providerId, first)) return first;
    const key = cacheKey(clientId, providerId);
    // a read that already replaced it is joined, never asked twice
    if (this.cache.get(key) === first) this.forget(key);
    const fresh = await this.fetch(clientId, providerId, false);
    if (this.boundToCurrent(clientId, providerId, fresh)) return fresh;
    if (this.cache.get(key) === fresh) this.forget(key);
    log('[credential-broker] %s: %s answered for another version of the definition than this host holds', providerId, clientId);
    throw relayedVersionChanged(providerId);
  }

  // an answer without forDigest never serves a relayed definition
  private boundToCurrent(clientId: string, providerId: string, cached: Cached): boolean {
    const expected = this.deps.relayedDigest?.(clientId, providerId);
    if (expected === undefined || cached.credential === undefined) return true;
    return cached.credential.type === 'api_key' && cached.credential.env?.[RELAYED_DIGEST_ENV] === expected;
  }

  // the cached credential while valid, else the one answer in flight for this client and provider, else a new ask
  private fetch(clientId: string, providerId: string, refresh: boolean): Promise<Cached> {
    const key = cacheKey(clientId, providerId);
    const cached = this.cache.get(key);
    if (!refresh && this.valid(cached)) return Promise.resolve(cached);
    const pending = this.asking.get(key);
    if (pending) return pending;
    const asked: Promise<Cached> = this.ask(clientId, providerId, this.generations.get(key) ?? 0).finally(() => {
      if (this.asking.get(key) === asked) this.asking.delete(key);
    });
    this.asking.set(key, asked);
    return asked;
  }

  private async ask(clientId: string, providerId: string, generation: number): Promise<Cached> {
    let answer: BrokerAnswer;
    try {
      answer = await this.deps.remote.credentials(providerId, clientId);
    } catch (err) {
      if (err instanceof Error && err.message === CREDENTIAL_CLIENT_ABSENT) throw new ClientAbsent(clientId);
      log('[credential-broker] %s: %s did not answer: %s', providerId, clientId, err instanceof Error ? err.message : String(err));
      throw err;
    }
    const cached: Cached = { credential: credentialOf(answer, this.now()) };
    const key = cacheKey(clientId, providerId);
    if (!this.disposed && (this.generations.get(key) ?? 0) === generation) this.cache.set(key, cached);
    log('[credential-broker] %s: %s answered %s', providerId, clientId, answer.type);
    return cached;
  }

  // a turn whose device is away waits, behind one Sign-in needed prompt per pin and provider, until that device answers or the read or its turn is stopped
  private waitForSignIn(pin: ClientPin, signIn: SignInPrompts, provider: string, readSignal: AbortSignal | undefined): Promise<Cached> {
    const signal = readSignal && pin.stop ? AbortSignal.any([readSignal, pin.stop]) : readSignal ?? pin.stop;
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise<Cached>((resolve, reject) => {
      const joined = [...this.waits].find((candidate) => candidate.pin === pin && candidate.provider === provider);
      const owner = credentialOwner(this.deps.remote, provider, pin);
      const wait: SignInWait = joined ?? { pin, provider, signIn, waiters: new Set(), prompt: undefined, reason: owner.kind === 'pending' ? owner.reason : undefined, asking: false, again: false };
      const aborted = (): void => {
        if (!wait.waiters.delete(waiter)) return;
        if (wait.waiters.size === 0) this.settle(wait, () => undefined);
        reject(signal?.reason);
      };
      const waiter: Waiter = { resolve, reject, unlisten: () => signal?.removeEventListener('abort', aborted) };
      wait.waiters.add(waiter);
      signal?.addEventListener('abort', aborted, { once: true });
      if (joined) return;
      this.waits.add(wait);
      if (wait.reason !== undefined) log('[credential-broker] %s: the sign-ins of the turn\'s device %s are not known yet (%s); waiting for them', provider, pin.clientId, wait.reason);
      else log('[credential-broker] %s: the turn\'s device %s is not attached; waiting for its sign-in', provider, pin.clientId);
      this.raisePrompt(wait);
      // the device may have come back between the absent answer and this wait
      if (pin.clientId !== undefined && this.deps.remote.clients.attached(pin.clientId)) this.askAgain(wait);
    });
  }

  private raisePrompt(wait: SignInWait): void {
    wait.prompt?.dispose();
    const { provider } = wait;
    const actions = {
      continueWith: (clientId: string) => this.continueWith(wait, clientId),
      cancel: () => this.settle(wait, (each) => each.reject(new LocalizedError(l('The chat closed before a sign-in for {0} arrived.', provider), { cause: 'credential' }))),
    };
    wait.prompt = wait.reason === undefined ? wait.signIn.raise(provider, actions) : wait.signIn.raise(provider, actions, clientPendingText(wait.reason, provider));
  }

  // "Continue with my sign-in": only an explicit click on an attached device moves a turn to it
  private continueWith(wait: SignInWait, clientId: string): void {
    if (!this.waits.has(wait) || !this.deps.remote.clients.attached(clientId)) return;
    const previous = wait.pin.clientId;
    repin(wait.pin, clientId);
    log('[credential-broker] %s: the turn moved from %s to %s at that device\'s request', wait.provider, previous, clientId);
    for (const each of this.waits) if (each.pin === wait.pin) this.askAgain(each);
    if (previous !== undefined) this.evictUnpinned(previous);
  }

  private askAgain(wait: SignInWait): void {
    const clientId = wait.pin.clientId;
    if (clientId === undefined) return;
    if (wait.asking) {
      wait.again = true;
      return;
    }
    settlePinnedUser(this.deps.remote, wait.pin);
    const owner = credentialOwner(this.deps.remote, wait.provider, wait.pin);
    // still not known: no ask, which this computer would judge against sign-ins it has not read; the prompt says why
    if (owner.kind === 'pending') {
      if (owner.reason !== wait.reason) {
        wait.reason = owner.reason;
        this.raisePrompt(wait);
      }
      return;
    }
    if (!clientEntryServes(clientId, wait.provider)) {
      this.settle(wait, (waiter) => waiter.resolve({ credential: undefined }));
      return;
    }
    const saidPending = wait.reason !== undefined;
    wait.reason = undefined;
    wait.asking = true;
    wait.again = false;
    this.fetchBound(clientId, wait.provider, false).then(
      (cached) => this.settle(wait, (waiter) => waiter.resolve(cached)),
      (err: unknown) => {
        wait.asking = false;
        if (!(err instanceof ClientAbsent)) {
          this.settle(wait, (waiter) => waiter.reject(err));
          return;
        }
        // the device went away once its sign-ins were known: the prompt says so instead
        if (saidPending && this.waits.has(wait)) this.raisePrompt(wait);
        if (wait.again) this.askAgain(wait);
      },
    );
  }

  private settle(wait: SignInWait, each: (waiter: Waiter) => void): void {
    if (!this.waits.delete(wait)) return;
    wait.prompt?.dispose();
    for (const waiter of wait.waiters) {
      waiter.unlisten();
      each(waiter);
    }
    wait.waiters.clear();
  }

  // nothing cached for the key is served again, and no answer in flight for it is cached
  private forget(key: string): void {
    this.cache.delete(key);
    this.asking.delete(key);
    this.generations.set(key, (this.generations.get(key) ?? 0) + 1);
  }

  // a detached device's credentials stay only while a turn is pinned to it
  private evictUnpinned(clientId: string): void {
    if (this.deps.remote.clients.attached(clientId) || pinnedClients().has(clientId)) return;
    const prefix = cacheKey(clientId, '');
    for (const key of new Set([...this.cache.keys(), ...this.asking.keys()])) if (key.startsWith(prefix)) this.forget(key);
    this.lastAuth.delete(clientId);
  }

  private forgetAsks(clientId: string): void {
    const prefix = cacheKey(clientId, '');
    for (const key of [...this.asking.keys()]) if (key.startsWith(prefix)) this.asking.delete(key);
  }

  // a turn and a sub-call both fail at once, with the cause pi reads as a credential failure
  private absent(providerId: string, kind: 'turn' | 'subcall'): Error {
    log('[credential-broker] %s: the %s\'s client is not attached', providerId, kind);
    return clientNotConnected(providerId);
  }

  private pending(providerId: string, reason: ClientPending): Error {
    log('[credential-broker] %s: the run\'s client\'s sign-ins are not known yet (%s)', providerId, reason);
    return clientPendingError(providerId, reason);
  }
}
