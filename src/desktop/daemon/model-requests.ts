// The endpoint.execute requests clients hold open on this daemon's core, each held in the run registry until its close, its
// client's detach or loss, or the idle expiry core's EndpointHandles applies to it (docs/invariants.md "A pending switch waits
// only on running agents ...").
import type { Disposable } from '../../platform/disposable';
import { ENDPOINT_HANDLE_IDLE_MS, endpointRefusalCode } from '../../shared/endpoint-relay';
import type { RunRegistry } from './run-registry';

export interface ModelRequests extends Disposable {
  // one endpoint.execute call of the client, which `forward` sends to core
  call(clientId: string, method: string, params: unknown, forward: () => Promise<unknown>): Promise<unknown>;
  dropClient(clientId: string): void;
}

interface Held {
  readonly clientId: string;
  readonly entry: Disposable;
  pending: number;
  idle: NodeJS.Timeout | undefined;
}

const handleOf = (value: unknown): string | undefined => {
  const handle = typeof value === 'object' && value !== null ? (value as { readonly handle?: unknown }).handle : undefined;
  return typeof handle === 'string' ? handle : undefined;
};

export function createModelRequests(registry: Pick<RunRegistry, 'modelRequest'>, idleMs: number = ENDPOINT_HANDLE_IDLE_MS): ModelRequests {
  // by client id and core's handle
  const held = new Map<string, Held>();
  const keyOf = (clientId: string, handle: string): string => `${clientId}\n${handle}`;

  const release = (key: string): void => {
    const request = held.get(key);
    if (request === undefined) return;
    held.delete(key);
    clearTimeout(request.idle);
    request.entry.dispose();
  };

  const settled = (key: string, request: Held): void => {
    request.pending--;
    if (request.pending > 0 || held.get(key) !== request) return;
    request.idle = setTimeout(() => release(key), idleMs);
  };

  const open = async (clientId: string, forward: () => Promise<unknown>): Promise<unknown> => {
    // an open under way is already work in progress
    const entry = registry.modelRequest();
    let answer: unknown;
    try {
      answer = await forward();
    } catch (err) {
      entry.dispose();
      throw err;
    }
    const handle = handleOf(answer);
    if (handle === undefined) {
      entry.dispose();
      return answer;
    }
    const key = keyOf(clientId, handle);
    release(key);
    const request: Held = { clientId, entry, pending: 1, idle: undefined };
    held.set(key, request);
    settled(key, request);
    return answer;
  };

  return {
    call: async (clientId, method, params, forward) => {
      if (method === 'endpoint.execute.open') return open(clientId, forward);
      const handle = handleOf(params);
      if (handle === undefined) return forward();
      const key = keyOf(clientId, handle);
      if (method === 'endpoint.execute.close') {
        release(key);
        return forward();
      }
      const request = held.get(key);
      if (request === undefined) return forward();
      request.pending++;
      clearTimeout(request.idle);
      request.idle = undefined;
      try {
        return await forward();
      } catch (err) {
        const code = endpointRefusalCode(err);
        if (code === 'unknown-handle' || code === 'expired') release(key);
        throw err;
      } finally {
        settled(key, request);
      }
    },
    dropClient: (clientId) => {
      for (const [key, request] of [...held]) if (request.clientId === clientId) release(key);
    },
    dispose: () => {
      for (const key of [...held.keys()]) release(key);
    },
  };
}
