import type { ClassifierRejection } from '../../shared/types/settings';

/**
 * How long a refused classifier credential is skipped before one request probes it again. A 402 can
 * clear with no credential change (credit added to the same key), so a refusal never blocks for good.
 */
export const CLASSIFIER_PROBE_AFTER_MS: number = 5 * 60_000;

const REJECTION_BY_STATUS: Readonly<Record<number, ClassifierRejection>> = {
  401: 'unauthorized',
  402: 'payment-required',
  403: 'forbidden',
};

/** A refusal of the credential itself, as opposed to a failure of one request (429, 5xx, a timeout). */
export function credentialRejectionOf(status: number | undefined): ClassifierRejection | null {
  return status === undefined ? null : (REJECTION_BY_STATUS[status] ?? null);
}

export type ClassifierOutcome =
  | { kind: 'answered' }
  | { kind: 'rejected'; reason: ClassifierRejection }
  | { kind: 'failed' };

interface OpenBreaker {
  reason: ClassifierRejection;
  openedAt: number;
  probing: boolean;
}

/** A classifier model of a provider. */
export interface ClassifierRef {
  readonly provider: string;
  readonly id: string;
}

/** One request's claim on a classifier; a reset of its provider in between makes its outcome stale. */
export interface ClassifierTicket {
  readonly ref: ClassifierRef;
  readonly generation: number;
  /** The breakers open at claim, by key: only their probe may clear them or end their probe. */
  readonly probes: ReadonlyMap<string, Readonly<OpenBreaker>>;
}

export interface ClassifierBreakers {
  /** Whether selection may route a request to `ref` now. */
  admits(ref: ClassifierRef): boolean;
  /** Claims a request right after selection; on a breaker past its cooldown this is the one probe. */
  claim(ref: ClassifierRef): ClassifierTicket;
  settle(ticket: ClassifierTicket, outcome: ClassifierOutcome): void;
  /** The provider's credential changed, so no refusal of it or its models describes it any more. */
  reset(provider: string): void;
  /** The refusal that keeps `ref` out: its provider's credential, else the model's own, until an answer or a reset clears it. */
  rejection(ref: ClassifierRef): ClassifierRejection | undefined;
  /** The refusal of `provider`'s credential, else one of its models', until an answer or a reset clears it. */
  providerRejection(provider: string): ClassifierRejection | undefined;
  /** Fires when any provider's rejection appears, changes or clears, and whenever `admits` changes: a cooldown ends, a probe starts or fails. */
  onChange(listener: () => void): () => void;
  /** Cancels every cooldown timer. */
  dispose(): void;
}

/** Runs `run` after `ms` and returns its cancel; the default never keeps the process alive. */
export type ScheduleTimer = (run: () => void, ms: number) => () => void;

const unrefTimer: ScheduleTimer = (run, ms) => {
  const timer = setTimeout(run, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

// A provider id has no `/`, so a model's key never equals a provider's.
const modelKey = (ref: ClassifierRef): string => `${ref.provider}/${ref.id}`;
const keysOf = (ref: ClassifierRef): readonly string[] => [ref.provider, modelKey(ref)];
// A 403 can refuse one model the plan lacks (GitHub Copilot) while the credential serves the provider's others; 401 and 402 describe the credential.
const keyOf = (ref: ClassifierRef, reason: ClassifierRejection): string => (reason === 'forbidden' ? modelKey(ref) : ref.provider);

/** Circuit breakers for the memory-judge classifiers, per provider and per model; see "Memory judges" in docs/invariants.md. */
export function createClassifierBreakers(now: () => number = () => performance.now(), schedule: ScheduleTimer = unrefTimer): ClassifierBreakers {
  const open = new Map<string, OpenBreaker>();
  const cooldowns = new Map<string, () => void>();
  const generations = new Map<string, number>();
  const listeners = new Set<() => void>();
  const notify = (): void => {
    for (const listener of listeners) listener();
  };
  const generationOf = (provider: string): number => generations.get(provider) ?? 0;
  const cancelCooldown = (key: string): void => {
    cooldowns.get(key)?.();
    cooldowns.delete(key);
  };
  const close = (key: string): boolean => {
    cancelCooldown(key);
    return open.delete(key);
  };
  const admitsKey = (key: string): boolean => {
    const breaker = open.get(key);
    return !breaker || (!breaker.probing && now() - breaker.openedAt >= CLASSIFIER_PROBE_AFTER_MS);
  };

  return {
    admits(ref) {
      return keysOf(ref).every(admitsKey);
    },

    claim(ref) {
      const probes = new Map<string, OpenBreaker>();
      let started = false;
      for (const key of keysOf(ref)) {
        const breaker = open.get(key);
        if (!breaker) continue;
        probes.set(key, breaker);
        if (!breaker.probing) {
          breaker.probing = true;
          started = true;
        }
      }
      if (started) notify();
      return { ref, generation: generationOf(ref.provider), probes };
    },

    settle(ticket, outcome) {
      if (ticket.generation !== generationOf(ticket.ref.provider)) return;
      const target = outcome.kind === 'rejected' ? keyOf(ticket.ref, outcome.reason) : undefined;
      let changed = false;
      for (const key of keysOf(ticket.ref)) {
        const breaker = open.get(key);
        // A request claimed before this breaker opened says nothing newer than the refusal that opened it.
        if (breaker && ticket.probes.get(key) !== breaker) continue;
        if (outcome.kind === 'answered') {
          if (breaker) changed = close(key) || changed;
        } else if (outcome.kind === 'rejected' && key === target) {
          cancelCooldown(key);
          open.set(key, { reason: outcome.reason, openedAt: now(), probing: false });
          cooldowns.set(key, schedule(() => {
            cooldowns.delete(key);
            notify();
          }, CLASSIFIER_PROBE_AFTER_MS));
          if (breaker?.reason !== outcome.reason) changed = true;
        } else if (breaker) {
          // A transient failure, or a refusal the other breaker holds, says nothing about this one: the next request probes again.
          breaker.probing = false;
          changed = true;
        }
      }
      if (changed) notify();
    },

    reset(provider) {
      generations.set(provider, generationOf(provider) + 1);
      let closed = false;
      for (const key of [...open.keys()]) {
        if (key === provider || key.startsWith(`${provider}/`)) closed = close(key) || closed;
      }
      if (closed) notify();
    },

    rejection(ref) {
      return open.get(ref.provider)?.reason ?? open.get(modelKey(ref))?.reason;
    },

    providerRejection(provider) {
      const own = open.get(provider)?.reason;
      if (own) return own;
      for (const [key, breaker] of open) if (key.startsWith(`${provider}/`)) return breaker.reason;
      return undefined;
    },

    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    dispose() {
      for (const provider of [...cooldowns.keys()]) cancelCooldown(provider);
    },
  };
}
