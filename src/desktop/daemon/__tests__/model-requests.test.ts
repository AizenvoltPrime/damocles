import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ENDPOINT_HANDLE_IDLE_MS, endpointRefusal } from '../../../shared/endpoint-relay';
import { createModelRequests } from '../model-requests';
import { createRunRegistry } from '../run-registry';

const HANDLE = '0123456789abcdef0123456789abcdef';
const OTHER = 'fedcba9876543210fedcba9876543210';
const OPEN = 'endpoint.execute.open';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the routed model requests a daemon serves', () => {
  it('counts a request from its open, while the open is under way, until its close', async () => {
    const registry = createRunRegistry();
    const requests = createModelRequests(registry);
    let answer!: (value: unknown) => void;
    const opening = requests.call('device-a', OPEN, {}, () => new Promise((resolve) => { answer = resolve; }));
    expect(registry.modelRequests()).toBe(1);
    answer({ handle: HANDLE });
    expect(await opening).toEqual({ handle: HANDLE });
    expect(registry.modelRequests()).toBe(1);
    await requests.call('device-a', 'endpoint.execute.read', { handle: HANDLE }, async () => ({ data: new Uint8Array(), done: true }));
    expect(registry.modelRequests()).toBe(1);
    await requests.call('device-a', 'endpoint.execute.close', { handle: HANDLE }, async () => undefined);
    expect(registry.modelRequests()).toBe(0);
  });

  it('counts no open core refused', async () => {
    const registry = createRunRegistry();
    const requests = createModelRequests(registry);
    await expect(requests.call('device-a', OPEN, {}, () => Promise.reject(endpointRefusal('too-many-open')))).rejects.toThrow('too-many-open');
    expect(registry.modelRequests()).toBe(0);
  });

  // core's handle expires on the same rule, so a client that stops calling holds no switch for longer
  it('lets go of a request ENDPOINT_HANDLE_IDLE_MS after its last call ended, never while a call is under way', async () => {
    const registry = createRunRegistry();
    const requests = createModelRequests(registry);
    await requests.call('device-a', OPEN, {}, async () => ({ handle: HANDLE }));
    vi.advanceTimersByTime(ENDPOINT_HANDLE_IDLE_MS - 1);
    let answer!: (value: unknown) => void;
    const reading = requests.call('device-a', 'endpoint.execute.read', { handle: HANDLE }, () => new Promise((resolve) => { answer = resolve; }));
    vi.advanceTimersByTime(ENDPOINT_HANDLE_IDLE_MS * 3);
    expect(registry.modelRequests()).toBe(1);
    answer({ data: new Uint8Array(), done: false });
    await reading;
    vi.advanceTimersByTime(ENDPOINT_HANDLE_IDLE_MS - 1);
    expect(registry.modelRequests()).toBe(1);
    vi.advanceTimersByTime(1);
    expect(registry.modelRequests()).toBe(0);
  });

  it('lets go of a request core no longer holds', async () => {
    const registry = createRunRegistry();
    const requests = createModelRequests(registry);
    await requests.call('device-a', OPEN, {}, async () => ({ handle: HANDLE }));
    await requests.call('device-a', OPEN, {}, async () => ({ handle: OTHER }));
    await expect(requests.call('device-a', 'endpoint.execute.read', { handle: HANDLE }, () => Promise.reject(endpointRefusal('expired')))).rejects.toThrow('expired');
    expect(registry.modelRequests()).toBe(1);
    await expect(requests.call('device-a', 'endpoint.execute.head', { handle: OTHER }, () => Promise.reject(endpointRefusal('upstream-failed')))).rejects.toThrow('upstream-failed');
    expect(registry.modelRequests()).toBe(1);
    await expect(requests.call('device-a', 'endpoint.execute.head', { handle: OTHER }, () => Promise.reject(endpointRefusal('unknown-handle')))).rejects.toThrow('unknown-handle');
    expect(registry.modelRequests()).toBe(0);
  });

  it('keys each request by its client, and drops only the client that detached or was lost', async () => {
    const registry = createRunRegistry();
    const requests = createModelRequests(registry);
    await requests.call('device-a', OPEN, {}, async () => ({ handle: HANDLE }));
    await requests.call('device-b', OPEN, {}, async () => ({ handle: HANDLE }));
    await requests.call('device-b', 'endpoint.execute.close', { handle: OTHER }, async () => undefined);
    expect(registry.modelRequests()).toBe(2);
    requests.dropClient('device-a');
    expect(registry.modelRequests()).toBe(1);
    await requests.call('device-a', 'endpoint.execute.close', { handle: HANDLE }, async () => undefined);
    expect(registry.modelRequests()).toBe(1);
    requests.dispose();
    expect(registry.modelRequests()).toBe(0);
    vi.advanceTimersByTime(ENDPOINT_HANDLE_IDLE_MS);
    expect(registry.modelRequests()).toBe(0);
  });
});
