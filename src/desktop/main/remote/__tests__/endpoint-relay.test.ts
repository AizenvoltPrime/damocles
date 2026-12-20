import { afterEach, describe, expect, it, vi } from 'vitest';
import { ENDPOINT_HANDLE_IDLE_MS, ENDPOINT_HANDLE_PATTERN, ENDPOINT_OPEN_LOCAL_RESERVED, ENDPOINT_OPEN_MAX_PER_HOST, ENDPOINT_QUEUE_MAX_PER_HOST, ENDPOINT_QUEUE_WAIT_MS, type EndpointAsker, type EndpointOpenParams, type EndpointRelayCalls, type ExecuteEndpointTarget, type ViaHostEndpointTarget } from '../../../../shared/endpoint-relay';
import { OFFLINE_GRACE_MS, type HostReconnect } from '../../../../shared/host-connection';
import type { LocatedDefinition } from '../../../../shared/user-models';
import { builtinsNeedingUpdate } from '../../../../shared/remote-user';
import { EndpointRelay, LOOPBACK_ASKER_HOST_ID, plainHttpUrl, urlAtOrigin, urlWithinBase, type HostAttach, type ServeCalls } from '../endpoint-relay';
import { HOST_ID } from '../../../daemon/control-messages';

const ASKER_X: EndpointAsker = { hostId: 'x', attachId: 'a'.repeat(32) };
const INNER = 'f'.repeat(32);
const BASE = 'http://127.0.0.1:11434/v1';

// this computer's core lists only its host-located definitions: 'here' lives on this computer, so it is in no list;
// 'raw-on-x' has a model-level header, so the source hosts receive leaves it out, yet a local chat still reaches it on X
const LOCATED: LocatedDefinition[] = [{ id: 'on-x', hostId: 'x', baseUrl: BASE }, { id: 'on-y', hostId: 'y', baseUrl: BASE }, { id: 'raw-on-x', hostId: 'x', baseUrl: 'http://127.0.0.1:8081/v1' }];

const openOf = (target: ViaHostEndpointTarget, purpose: 'model' | 'probe' = 'model'): EndpointOpenParams<ViaHostEndpointTarget> => ({ target, method: 'POST', headers: [['content-type', 'application/json']], bodyBytes: 0, purpose });

interface FakeHost {
  readonly attach: HostAttach;
  readonly calls: string[];
  usable: boolean;
  ready: boolean;
  reconnect: HostReconnect | undefined;
}

function fakeHost(asker: EndpointAsker, executes = true, templateVars = true, builtinsNeedUpdate: readonly string[] = []): FakeHost {
  const calls: string[] = [];
  let next = 0;
  const execute: EndpointRelayCalls<ExecuteEndpointTarget> = {
    open: async ({ target }) => {
      calls.push(`open ${target.url}`);
      return { handle: (next++).toString(16).padStart(32, '0') };
    },
    write: async ({ handle, data }) => {
      calls.push(`write ${handle}`);
      return { received: data.byteLength };
    },
    head: async ({ handle }) => {
      calls.push(`head ${handle}`);
      return { state: 'answered', status: 200, headers: [] };
    },
    read: async ({ handle }) => {
      calls.push(`read ${handle}`);
      return { data: new Uint8Array([1]), done: true };
    },
    close: async ({ handle }) => {
      calls.push(`close ${handle}`);
    },
  };
  const host: FakeHost = { attach: { asker, executes, templateVars, builtinsNeedUpdate, ready: () => host.ready, usable: () => host.usable, reconnect: () => host.reconnect, execute }, calls, usable: true, ready: true, reconnect: undefined };
  return host;
}

function relayOf(): { relay: EndpointRelay; served: unknown[]; detached: EndpointAsker[]; changes: number[]; lines: string[] } {
  const served: unknown[] = [];
  const detached: EndpointAsker[] = [];
  const changes: number[] = [];
  const lines: string[] = [];
  const serve: ServeCalls = {
    open: async (params) => {
      served.push(params);
      return { handle: INNER };
    },
    write: async (params) => {
      served.push(params);
      return { received: params.data.byteLength };
    },
    head: async (params) => {
      served.push(params);
      return { state: 'pending' };
    },
    read: async (params) => {
      served.push(params);
      return { data: new Uint8Array(), done: false };
    },
    close: async (params) => {
      served.push(params);
    },
  };
  const relay = new EndpointRelay({
    serve,
    serveDetach: async (asker) => {
      detached.push(asker);
    },
    located: async () => LOCATED,
    hostsChanged: () => changes.push(changes.length),
    log: (line) => lines.push(line),
  });
  return { relay, served, detached, changes, lines };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('urlWithinBase', () => {
  it('admits the base and paths below it on a segment boundary, at the same origin', () => {
    expect(urlWithinBase(`${BASE}/chat/completions`, BASE)).toBe(true);
    expect(urlWithinBase(`${BASE}/models?limit=5`, BASE)).toBe(true);
    expect(urlWithinBase(BASE, BASE)).toBe(true);
    expect(urlWithinBase(`${BASE}/models`, `${BASE}/`)).toBe(true);
    expect(urlWithinBase('http://127.0.0.1:11434/api/show', 'http://127.0.0.1:11434')).toBe(true);
  });

  it('refuses a sibling path, another origin, and every spelling the URL parser would rewrite', () => {
    for (const url of [
      'http://127.0.0.1:11434/v1evil',
      'http://127.0.0.1:11434/admin',
      'http://127.0.0.1:11435/v1/models',
      'https://127.0.0.1:11434/v1/models',
      'http://localhost:11434/v1/models',
      'http://127.0.0.1:11434/v1/../admin',
      'http://127.0.0.1:11434/v1/%2e%2e/admin',
      'http://127.0.0.1:11434/v1/%2E%2E/admin',
      'http://127.0.0.1:11434/v1/./models',
      'http://127.0.0.1:11434/v1\\..\\admin',
      'http://127.0.0.1:11434/v1/mo\tdels',
      'http://127.0.0.1:11434/v1/mo\r\ndels',
      'HTTP://127.0.0.1:11434/v1/models',
      'http://user:pw@127.0.0.1:11434/v1/models',
      'http://127.0.0.1:11434@evil.example/v1/models',
      'http://127.0.0.1:11434/v1/models#frag',
      'file:///etc/passwd',
      'not a url',
    ]) expect(urlWithinBase(url, BASE), url).toBe(false);
    expect(urlWithinBase('http://127.0.0.1:11434/v1%2Fx', BASE)).toBe(false);
  });

  it('takes a draft probe\'s address only as a plain http(s) one in the parser\'s spelling', () => {
    expect(plainHttpUrl('http://192.168.1.20:8080/v1/models')).toBe(true);
    expect(plainHttpUrl('http://192.168.1.20:8080/v1/../models')).toBe(false);
    expect(plainHttpUrl('ftp://192.168.1.20/models')).toBe(false);
  });

  it('refuses an escaped separator, escape, control or non-ASCII byte inside a segment, which a server could decode into another path', () => {
    for (const escape of ['%2F', '%2f', '%5C', '%5c', '%2E', '%2e', '%40', '%25', '%00', '%0A', '%7F', '%C3%A9']) {
      expect(urlWithinBase(`${BASE}/..${escape}admin`, BASE), escape).toBe(false);
      expect(plainHttpUrl(`http://127.0.0.1:8080/models${escape}x`), escape).toBe(false);
    }
    expect(urlWithinBase(`${BASE}/models%20list`, BASE)).toBe(true);
  });

  it('admits a saved definition\'s probe anywhere at its origin, and nowhere else', () => {
    expect(urlAtOrigin('http://127.0.0.1:11434/props?model=a', BASE)).toBe(true);
    expect(urlAtOrigin('http://127.0.0.1:11435/props', BASE)).toBe(false);
    expect(urlAtOrigin('http://127.0.0.1:11434/a%2Fb', BASE)).toBe(false);
  });
});

describe('EndpointRelay', () => {
  it('forwards a host\'s calls to this computer\'s core with the attach as the asker, whatever the params carry', async () => {
    const { relay, served } = relayOf();
    const calls = relay.forward(ASKER_X);
    const smuggled = { target: { definitionId: 'here', suffix: '/chat/completions' }, method: 'POST' as const, headers: [], bodyBytes: 0, purpose: 'model' as const, asker: { hostId: 'y', attachId: 'b'.repeat(32) } };
    expect(await calls.open(smuggled)).toEqual({ handle: INNER });
    await calls.read({ handle: INNER, asker: { hostId: 'y' } } as never);
    await calls.close({ handle: INNER });
    expect(served.map((params) => (params as { asker: EndpointAsker }).asker)).toEqual([ASKER_X, ASKER_X, ASKER_X]);
  });

  it('refuses a host that is not attached, not usable or without userModels, and tells the connected state', async () => {
    const { relay } = relayOf();
    const target = { hostId: 'x', url: `${BASE}/chat/completions`, definitionId: 'on-x' };
    await expect(relay.viaHost.open(openOf(target))).rejects.toThrow('ENDPOINT_REFUSED:endpoint-host-offline');
    expect(relay.connected('x')).toBe(false);
    const x = fakeHost(ASKER_X);
    x.ready = false;
    x.usable = false;
    const attached = relay.attached(x.attach);
    expect(relay.connected('x')).toBe(false);
    x.ready = true;
    x.usable = true;
    expect(relay.connected('x')).toBe(true);
    expect(relay.needsUpdate('x')).toBe(false);
    x.usable = false;
    await expect(relay.viaHost.open(openOf(target))).rejects.toThrow('ENDPOINT_REFUSED:endpoint-host-offline');
    attached.dispose();
    const older = fakeHost(ASKER_X, false);
    relay.attached(older.attach);
    await expect(relay.viaHost.open(openOf(target))).rejects.toThrow('ENDPOINT_REFUSED:endpoint-host-offline');
    expect(older.calls).toEqual([]);
    expect(relay.connected('x')).toBe(false);
    expect(relay.needsUpdate('x')).toBe(true);
    expect(relay.templateVarsNeedUpdate('x')).toBe(false);
  });

  it('says a connected host whose daemon predates chat template variables needs an update for them alone', () => {
    const { relay } = relayOf();
    relay.attached(fakeHost(ASKER_X, true, false).attach);
    expect(relay.connected('x')).toBe(true);
    expect(relay.needsUpdate('x')).toBe(false);
    expect(relay.templateVarsNeedUpdate('x')).toBe(true);
  });

  // a host that predates user models takes no built-in provider's extras or route, so each such row needs its update too
  it('names the built-in providers a connected host\'s daemon refuses extras and a route for, a host that predates user models included', () => {
    const { relay } = relayOf();
    const attached = relay.attached(fakeHost(ASKER_X, true, true, ['stepfun']).attach);
    expect(relay.needsUpdate('x')).toBe(false);
    expect(relay.builtinsNeedUpdate('x')).toEqual(['stepfun']);
    attached.dispose();
    const older = builtinsNeedingUpdate([]);
    relay.attached(fakeHost(ASKER_X, false, false, older).attach);
    expect(relay.needsUpdate('x')).toBe(true);
    expect(relay.builtinsNeedUpdate('x')).toEqual(older);
    expect(older).toEqual(expect.arrayContaining(['anthropic', 'openai', 'deepseek', 'stepfun']));
  });

  it('keeps a host connected through a heartbeat blip shorter than the grace, turns it once past the grace and once on the resume, and refuses an open during the blip at once', async () => {
    vi.useFakeTimers();
    const { relay, changes } = relayOf();
    const x = fakeHost(ASKER_X);
    relay.attached(x.attach);
    const target = { hostId: 'x', url: `${BASE}/chat/completions`, definitionId: 'on-x' };
    const seen: boolean[] = [];
    const read = (): void => { seen.push(relay.connected('x')); };
    changes.length = 0;
    // a suspect that clears inside the grace
    x.usable = false;
    x.reconnect = { phase: 'suspect', since: Date.now() };
    relay.reconnectChanged();
    read();
    await expect(relay.viaHost.open(openOf(target))).rejects.toThrow('ENDPOINT_REFUSED:endpoint-host-offline');
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS - 1);
    read();
    x.usable = true;
    x.reconnect = undefined;
    relay.reconnectChanged();
    read();
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS * 2);
    // the grace's timer went with the resume: two notices, one per reconnect move, and never a disconnected read
    expect(changes).toHaveLength(2);
    expect(seen).toEqual([true, true, true]);
    // a loss past the grace turns it once, at the grace's end, and the resume turns it back
    seen.length = 0;
    changes.length = 0;
    x.usable = false;
    x.reconnect = { phase: 'suspect', since: Date.now() };
    relay.reconnectChanged();
    x.reconnect = { phase: 'waiting', since: x.reconnect.since, retryAt: Date.now() + 5000 };
    relay.reconnectChanged();
    read();
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS);
    expect(changes).toHaveLength(3);
    read();
    x.usable = true;
    x.reconnect = undefined;
    relay.reconnectChanged();
    read();
    expect(seen).toEqual([true, false, true]);
    expect(changes).toHaveLength(4);
    relay.dispose();
  });

  it('reads a host whose connection is not usable with no reconnect phase as away at once, since no loop will end it', () => {
    const { relay } = relayOf();
    const x = fakeHost(ASKER_X);
    relay.attached(x.attach);
    x.usable = false;
    expect(relay.connected('x')).toBe(false);
    const older = fakeHost({ hostId: 'y', attachId: 'b'.repeat(32) }, false);
    relay.attached(older.attach);
    older.usable = false;
    expect(relay.needsUpdate('y')).toBe(false);
  });

  it('reads a host whose grace ended while nothing moved as away at once, and drops its grace timer with its attach', async () => {
    vi.useFakeTimers();
    const { relay, changes } = relayOf();
    const x = fakeHost(ASKER_X);
    x.usable = false;
    x.reconnect = { phase: 'running', since: Date.now() - OFFLINE_GRACE_MS };
    const attached = relay.attached(x.attach);
    expect(relay.connected('x')).toBe(false);
    x.reconnect = { phase: 'suspect', since: Date.now() };
    relay.reconnectChanged();
    attached.dispose();
    changes.length = 0;
    await vi.advanceTimersByTimeAsync(OFFLINE_GRACE_MS * 2);
    expect(changes).toEqual([]);
  });

  it('refuses a definition not located on that host, an unknown one, a model request naming none, and a URL outside the base', async () => {
    const { relay } = relayOf();
    const x = fakeHost(ASKER_X);
    relay.attached(x.attach);
    await expect(relay.viaHost.open(openOf({ hostId: 'x', url: `${BASE}/chat/completions`, definitionId: 'on-y' }))).rejects.toThrow('ENDPOINT_REFUSED:not-relayed');
    await expect(relay.viaHost.open(openOf({ hostId: 'x', url: `${BASE}/chat/completions`, definitionId: 'here' }))).rejects.toThrow('ENDPOINT_REFUSED:not-relayed');
    await expect(relay.viaHost.open(openOf({ hostId: 'x', url: `${BASE}/chat/completions`, definitionId: 'gone' }))).rejects.toThrow('ENDPOINT_REFUSED:not-relayed');
    await expect(relay.viaHost.open(openOf({ hostId: 'x', url: `${BASE}/chat/completions` }))).rejects.toThrow('ENDPOINT_REFUSED:not-relayed');
    await expect(relay.viaHost.open(openOf({ hostId: 'x', url: 'http://127.0.0.1:11434/v1evil', definitionId: 'on-x' }))).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    await expect(relay.viaHost.open(openOf({ hostId: 'x', url: 'http://127.0.0.1:22/', definitionId: 'on-x' }))).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    await expect(relay.viaHost.open(openOf({ hostId: 'x', url: 'http://127.0.0.1:11434/v1/../admin' }, 'probe'))).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    expect(x.calls).toEqual([]);
    // a probe of an unsaved draft names no definition
    expect((await relay.viaHost.open(openOf({ hostId: 'x', url: 'http://127.0.0.1:8080/models' }, 'probe'))).handle).toMatch(ENDPOINT_HANDLE_PATTERN);
    expect(x.calls).toEqual(['open http://127.0.0.1:8080/models']);
  });

  it('reaches a definition located on the host that cannot be relayed to hosts, checked against its own base', async () => {
    const { relay } = relayOf();
    const x = fakeHost(ASKER_X);
    relay.attached(x.attach);
    await expect(relay.viaHost.open(openOf({ hostId: 'x', url: 'http://127.0.0.1:8081/v1/chat/completions', definitionId: 'raw-on-x' }))).resolves.toBeDefined();
    await expect(relay.viaHost.open(openOf({ hostId: 'x', url: `${BASE}/chat/completions`, definitionId: 'raw-on-x' }))).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    await expect(relay.viaHost.open(openOf({ hostId: 'y', url: 'http://127.0.0.1:8081/v1/chat/completions', definitionId: 'raw-on-x' }))).rejects.toThrow('ENDPOINT_REFUSED:not-relayed');
    expect(x.calls).toEqual(['open http://127.0.0.1:8081/v1/chat/completions']);
  });

  it('runs a request on the host under its own handle, which the host never chose, and logs only the origin', async () => {
    const { relay, lines } = relayOf();
    const x = fakeHost(ASKER_X);
    relay.attached(x.attach);
    const { handle } = await relay.viaHost.open(openOf({ hostId: 'x', url: `${BASE}/chat/completions?stream=true`, definitionId: 'on-x' }));
    expect(handle).not.toBe('0'.repeat(32));
    expect(await relay.viaHost.write({ handle, offset: 0, data: new Uint8Array([1, 2]) })).toEqual({ received: 2 });
    expect(await relay.viaHost.head({ handle })).toEqual({ state: 'answered', status: 200, headers: [] });
    expect(await relay.viaHost.read({ handle })).toEqual({ data: new Uint8Array([1]), done: true });
    await relay.viaHost.close({ handle });
    await relay.viaHost.close({ handle });
    const inner = '0'.repeat(32);
    expect(x.calls).toEqual([`open ${BASE}/chat/completions?stream=true`, `write ${inner}`, `head ${inner}`, `read ${inner}`, `close ${inner}`]);
    await expect(relay.viaHost.read({ handle })).rejects.toThrow('ENDPOINT_REFUSED:unknown-handle');
    expect(lines).toEqual(['[remote] endpoint.viaHost.open on x: http://127.0.0.1:11434 for on-x']);
  });

  describe('admission to a host', () => {
    const own = { hostId: 'x', url: `${BASE}/chat/completions`, definitionId: 'on-x' };
    const forY = { ...own, askedBy: 'y' };
    const forZ = { ...own, askedBy: 'z' };
    const RELAYED_MAX = ENDPOINT_OPEN_MAX_PER_HOST - ENDPOINT_OPEN_LOCAL_RESERVED;
    // an open's outcome once it settled, without awaiting one that waits for a slot
    const settle = (opening: Promise<{ handle: string }>): { readonly state: () => string; readonly handle: () => string } => {
      let state = 'waiting';
      let handle = '';
      opening.then((opened) => { state = 'open'; handle = opened.handle; }, (err: unknown) => { state = err instanceof Error ? err.message : String(err); });
      return { state: () => state, handle: () => handle };
    };

    it('admits at most the limit in all, of which asking hosts never take this computer\'s reserved slots', async () => {
      vi.useFakeTimers();
      const { relay } = relayOf();
      const x = fakeHost(ASKER_X);
      relay.attached(x.attach);
      const fromY = Array.from({ length: ENDPOINT_OPEN_MAX_PER_HOST }, () => settle(relay.viaHost.open(openOf(forY))));
      await vi.advanceTimersByTimeAsync(0);
      expect(fromY.filter((open) => open.state() === 'open')).toHaveLength(RELAYED_MAX);
      const own1 = settle(relay.viaHost.open(openOf(own)));
      const own2 = settle(relay.viaHost.open(openOf(own)));
      await vi.advanceTimersByTimeAsync(0);
      expect([own1.state(), own2.state()]).toEqual(['open', 'open']);
      // the host is full: a third local open waits behind the queued asks of Y
      const own3 = settle(relay.viaHost.open(openOf(own)));
      await vi.advanceTimersByTimeAsync(0);
      expect(own3.state()).toBe('waiting');
      expect(x.calls.filter((call) => call.startsWith('open'))).toHaveLength(ENDPOINT_OPEN_MAX_PER_HOST);
      // a slot freed below the reserve goes to the local open, ahead of Y's older ones
      await relay.viaHost.close({ handle: own1.handle() });
      await vi.advanceTimersByTimeAsync(0);
      expect(own3.state()).toBe('open');
      // the asking host's id never reaches the host that runs the request
      expect(x.calls.every((call) => !call.includes('y'))).toBe(true);
      relay.dispose();
    });

    it('shares the asking hosts\' slots by fewest open, so one asker never takes the rest while another waits', async () => {
      vi.useFakeTimers();
      const { relay } = relayOf();
      const x = fakeHost(ASKER_X);
      relay.attached(x.attach);
      const fromY = Array.from({ length: RELAYED_MAX }, () => settle(relay.viaHost.open(openOf(forY))));
      await vi.advanceTimersByTimeAsync(0);
      const moreY = settle(relay.viaHost.open(openOf(forY)));
      const fromZ = [settle(relay.viaHost.open(openOf(forZ))), settle(relay.viaHost.open(openOf(forZ)))];
      await vi.advanceTimersByTimeAsync(0);
      expect([moreY.state(), ...fromZ.map((open) => open.state())]).toEqual(['waiting', 'waiting', 'waiting']);
      // Y waited first, but Z has none open: each freed slot goes to Z until it holds as many as Y
      await relay.viaHost.close({ handle: fromY[0]!.handle() });
      await vi.advanceTimersByTimeAsync(0);
      expect([moreY.state(), ...fromZ.map((open) => open.state())]).toEqual(['waiting', 'open', 'waiting']);
      await relay.viaHost.close({ handle: fromY[1]!.handle() });
      await vi.advanceTimersByTimeAsync(0);
      expect([moreY.state(), ...fromZ.map((open) => open.state())]).toEqual(['waiting', 'open', 'open']);
      await relay.viaHost.close({ handle: fromY[2]!.handle() });
      await vi.advanceTimersByTimeAsync(0);
      expect(moreY.state()).toBe('open');
      relay.dispose();
    });

    it('refuses an open that waited past the deadline, and one past the queue\'s bound at once, as too-many-open', async () => {
      vi.useFakeTimers();
      const { relay, lines } = relayOf();
      const x = fakeHost(ASKER_X);
      relay.attached(x.attach);
      Array.from({ length: ENDPOINT_OPEN_MAX_PER_HOST }, () => settle(relay.viaHost.open(openOf(own))));
      await vi.advanceTimersByTimeAsync(0);
      const queued = Array.from({ length: ENDPOINT_QUEUE_MAX_PER_HOST }, () => settle(relay.viaHost.open(openOf(own))));
      const over = settle(relay.viaHost.open(openOf(own)));
      await vi.advanceTimersByTimeAsync(0);
      expect(over.state()).toBe('ENDPOINT_REFUSED:too-many-open');
      expect(queued.every((open) => open.state() === 'waiting')).toBe(true);
      await vi.advanceTimersByTimeAsync(ENDPOINT_QUEUE_WAIT_MS);
      expect(queued.every((open) => open.state() === 'ENDPOINT_REFUSED:too-many-open')).toBe(true);
      expect(lines.filter((line) => line.includes('waited'))).toHaveLength(ENDPOINT_QUEUE_MAX_PER_HOST);
      expect(x.calls.filter((call) => call.startsWith('open'))).toHaveLength(ENDPOINT_OPEN_MAX_PER_HOST);
      relay.dispose();
    });

    it('takes an open whose caller left out of the queue, and frees a slot once however its request ends', async () => {
      vi.useFakeTimers();
      const { relay } = relayOf();
      const x = fakeHost(ASKER_X);
      relay.attached(x.attach);
      const held = Array.from({ length: ENDPOINT_OPEN_MAX_PER_HOST }, () => settle(relay.viaHost.open(openOf(own))));
      await vi.advanceTimersByTimeAsync(0);
      const left = new AbortController();
      const leaving = settle(relay.viaHost.open(openOf(own), left.signal));
      const next = settle(relay.viaHost.open(openOf(own)));
      const after = settle(relay.viaHost.open(openOf(own)));
      left.abort(new Error('the chat stopped'));
      await vi.advanceTimersByTimeAsync(0);
      expect(leaving.state()).toBe('the chat stopped');
      // a close twice frees one slot: the first waiting open takes it, the second still waits
      await relay.viaHost.close({ handle: held[0]!.handle() });
      await relay.viaHost.close({ handle: held[0]!.handle() });
      await vi.advanceTimersByTimeAsync(0);
      expect([next.state(), after.state()]).toEqual(['open', 'waiting']);
      relay.dispose();
      await vi.advanceTimersByTimeAsync(0);
      expect(after.state()).toBe('ENDPOINT_REFUSED:endpoint-host-offline');
    });

    it('refuses a waiting open host-offline once the host\'s connection is not usable, when admitted or at the deadline', async () => {
      vi.useFakeTimers();
      const { relay } = relayOf();
      const x = fakeHost(ASKER_X);
      relay.attached(x.attach);
      const held = Array.from({ length: ENDPOINT_OPEN_MAX_PER_HOST }, () => settle(relay.viaHost.open(openOf(own))));
      await vi.advanceTimersByTimeAsync(0);
      const admitted = settle(relay.viaHost.open(openOf(own)));
      const timedOut = settle(relay.viaHost.open(openOf(own)));
      await vi.advanceTimersByTimeAsync(0);
      x.usable = false;
      x.reconnect = { phase: 'suspect', since: Date.now() };
      await relay.viaHost.close({ handle: held[0]!.handle() });
      await vi.advanceTimersByTimeAsync(0);
      expect(admitted.state()).toBe('ENDPOINT_REFUSED:endpoint-host-offline');
      // the refused open left its slot: the next waiting open takes it and is refused too
      expect(timedOut.state()).toBe('ENDPOINT_REFUSED:endpoint-host-offline');
      const late = settle(relay.viaHost.open(openOf(own)));
      await vi.advanceTimersByTimeAsync(0);
      expect(late.state()).toBe('ENDPOINT_REFUSED:endpoint-host-offline');
      expect(x.calls.filter((call) => call.startsWith('open'))).toHaveLength(ENDPOINT_OPEN_MAX_PER_HOST);
      relay.dispose();
    });

    it('refuses an open that waited past the deadline host-offline when the host\'s connection is not usable then', async () => {
      vi.useFakeTimers();
      const { relay } = relayOf();
      const x = fakeHost(ASKER_X);
      relay.attached(x.attach);
      Array.from({ length: ENDPOINT_OPEN_MAX_PER_HOST }, () => settle(relay.viaHost.open(openOf(own))));
      await vi.advanceTimersByTimeAsync(0);
      const waiting = settle(relay.viaHost.open(openOf(own)));
      await vi.advanceTimersByTimeAsync(0);
      x.usable = false;
      await vi.advanceTimersByTimeAsync(ENDPOINT_QUEUE_WAIT_MS);
      expect(waiting.state()).toBe('ENDPOINT_REFUSED:endpoint-host-offline');
      relay.dispose();
    });

    it('closes on the host an open whose caller left, however late the host answers it', async () => {
      vi.useFakeTimers();
      const { relay } = relayOf();
      const x = fakeHost(ASKER_X);
      let answer: (() => void) | undefined;
      let firstInner = '';
      const opens = x.attach.execute.open;
      (x.attach.execute as { open: typeof opens }).open = async (params, signal) => {
        if (firstInner !== '' || answer !== undefined) return opens(params, signal);
        await new Promise<void>((resolve) => (answer = resolve));
        const opened = await opens(params, signal);
        firstInner = opened.handle;
        return opened;
      };
      relay.attached(x.attach);
      const left = new AbortController();
      const leaving = settle(relay.viaHost.open(openOf(own), left.signal));
      await vi.advanceTimersByTimeAsync(0);
      left.abort(new Error('the chat stopped'));
      await vi.advanceTimersByTimeAsync(ENDPOINT_HANDLE_IDLE_MS * 2);
      expect(leaving.state()).toBe('the chat stopped');
      // the slot stays held while the host's open is out, so the host never counts more than main
      const others = Array.from({ length: ENDPOINT_OPEN_MAX_PER_HOST }, () => settle(relay.viaHost.open(openOf(own))));
      await vi.advanceTimersByTimeAsync(0);
      expect(others.filter((open) => open.state() === 'waiting')).toHaveLength(1);
      answer!();
      await vi.advanceTimersByTimeAsync(0);
      expect(x.calls).toContain(`close ${firstInner}`);
      expect(others.every((open) => open.state() === 'open')).toBe(true);
      relay.dispose();
    });

    it('holds the slot of an open whose caller left while the host opened it until it is closed there', async () => {
      const { relay } = relayOf();
      const x = fakeHost(ASKER_X);
      let answer!: () => void;
      const opens = x.attach.execute.open;
      (x.attach.execute as { open: typeof opens }).open = async (params, signal) => {
        await new Promise<void>((resolve) => (answer = resolve));
        return opens(params, signal);
      };
      relay.attached(x.attach);
      const left = new AbortController();
      const leaving = relay.viaHost.open(openOf(own), left.signal);
      await vi.waitFor(() => expect(answer).toBeDefined());
      left.abort(new Error('the chat stopped'));
      await expect(leaving).rejects.toThrow('the chat stopped');
      expect(x.calls).toEqual([]);
      answer();
      await vi.waitFor(() => expect(x.calls).toEqual([`open ${BASE}/chat/completions`, `close ${'0'.repeat(32)}`]));
      relay.dispose();
    });
  });

  it('admits a saved definition\'s probe at any path of its origin, and a model request only below its base', async () => {
    const { relay } = relayOf();
    const x = fakeHost(ASKER_X);
    relay.attached(x.attach);
    const props = { hostId: 'x', url: 'http://127.0.0.1:11434/props?model=a', definitionId: 'on-x' };
    await expect(relay.viaHost.open(openOf(props, 'probe'))).resolves.toBeDefined();
    await expect(relay.viaHost.open(openOf(props))).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
    await expect(relay.viaHost.open(openOf({ ...props, url: 'http://127.0.0.1:9999/props' }, 'probe'))).rejects.toThrow('ENDPOINT_REFUSED:outside-base');
  });

  it('names the loopback daemon\'s asker by an id no saved host can have', () => {
    expect(HOST_ID.test(LOOPBACK_ASKER_HOST_ID)).toBe(false);
  });

  it('ends an attach\'s requests both ways when it detaches: its viaHost handles refuse host-offline and this computer\'s core drops its tokens', async () => {
    const { relay, detached, changes } = relayOf();
    const x = fakeHost(ASKER_X);
    const attached = relay.attached(x.attach);
    const { handle } = await relay.viaHost.open(openOf({ hostId: 'x', url: `${BASE}/chat/completions`, definitionId: 'on-x' }));
    attached.dispose();
    expect(detached).toEqual([ASKER_X]);
    expect(changes).toHaveLength(2);
    await expect(relay.viaHost.read({ handle })).rejects.toThrow('ENDPOINT_REFUSED:endpoint-host-offline');
    await relay.viaHost.close({ handle });
    // the host's connection is gone, so nothing is sent to it
    expect(x.calls.filter((call) => call.startsWith('close'))).toEqual([]);
    await expect(relay.viaHost.read({ handle })).rejects.toThrow('ENDPOINT_REFUSED:unknown-handle');
  });

  it('closes on its host a request the engine stopped calling, never one with a call pending, and every request of an ended engine', async () => {
    vi.useFakeTimers();
    const { relay } = relayOf();
    const x = fakeHost(ASKER_X);
    let release!: () => void;
    const slow = new Promise<void>((resolve) => (release = resolve));
    const reads = x.attach.execute.read;
    (x.attach.execute as { read: typeof reads }).read = async (params, signal) => {
      await slow;
      return reads(params, signal);
    };
    relay.attached(x.attach);
    const target = { hostId: 'x', url: `${BASE}/chat/completions`, definitionId: 'on-x' };
    const idle = await relay.viaHost.open(openOf(target));
    const polling = await relay.viaHost.open(openOf(target));
    const pending = relay.viaHost.read(polling);
    await vi.advanceTimersByTimeAsync(ENDPOINT_HANDLE_IDLE_MS * 2);
    expect(x.calls).toContain(`close ${'0'.repeat(32)}`);
    expect(x.calls).not.toContain(`close ${'1'.padStart(32, '0')}`);
    // the code the host's executor answers for a handle it expired
    await expect(relay.viaHost.read(idle)).rejects.toThrow('ENDPOINT_REFUSED:expired');
    await expect(relay.viaHost.read({ handle: 'e'.repeat(32) })).rejects.toThrow('ENDPOINT_REFUSED:unknown-handle');
    release();
    await expect(pending).resolves.toEqual({ data: new Uint8Array([1]), done: true });
    relay.localCoreStarted();
    await vi.advanceTimersByTimeAsync(0);
    expect(x.calls).toContain(`close ${'1'.padStart(32, '0')}`);
    relay.dispose();
  });
});
