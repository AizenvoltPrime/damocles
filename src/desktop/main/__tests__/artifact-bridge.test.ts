import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { STATE_QUOTA_BYTES, jsonDepthWithin, stateEntryBytes, type ArtifactPageResult } from '../../../shared/artifact-page-api';
import { installArtifactBridge, installCheckStateSnapshot, readStateSnapshot, requestStateSnapshot, type ArtifactBridge, type ArtifactBridgeDeps, type ArtifactPageView, type ClosingArtifactView } from '../artifacts/artifact-bridge';

vi.mock('electron', () => ({}));
// spied on, so a test can tell whether a set's JSON text was scanned
vi.mock('../../../shared/artifact-page-api', async (actual) => {
  const api = await actual<typeof import('../../../shared/artifact-page-api')>();
  return { ...api, stateEntryBytes: vi.fn(api.stateEntryBytes), jsonDepthWithin: vi.fn(api.jsonDepthWithin) };
});

const TOKEN = '0123456789abcdef0123456789abcdef';
const ORIGIN = `damocles-artifact://${TOKEN}`;
const ARTIFACT = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.tracker';
const TARGET = { authority: 'ssh:box', panelId: 'chat-2', artifactId: ARTIFACT };
let granted: boolean;
let documentGone: AbortController;
let VIEW: ArtifactPageView;
// the view's tab closed: main still knows its page as closing
let closingView: ClosingArtifactView | undefined;

interface Frame { detached: boolean; processId: number; routingId: number; url: string; origin: string }

class FakeContents extends EventEmitter {
  readonly id = 7;
  destroyed = false;
  readonly mainFrame: Frame = { detached: false, processId: 3, routingId: 1, url: `${ORIGIN}/index.html`, origin: ORIGIN };
  isDestroyed(): boolean {
    return this.destroyed;
  }
  getURL(): string {
    return this.mainFrame.url;
  }
}

type Handler = (event: unknown, raw: unknown) => Promise<ArtifactPageResult>;

let contents: FakeContents;
let handler: Handler;
let clock: number;
let logs: string[];
let supported: boolean;
const state = { get: vi.fn(), set: vi.fn(), remove: vi.fn(), keys: vi.fn() };
const stateBytes = vi.fn();
const actions = { sendToChat: vi.fn(), openFile: vi.fn(), model: vi.fn(), toolCall: vi.fn() };
const toolCallSettled = vi.fn();
let liveDataSupported: boolean;
const modelCallSettled = vi.fn();
let actionsSupported: boolean;
let deps: ArtifactBridgeDeps;
let bridge: ArtifactBridge;

beforeEach(() => {
  contents = new FakeContents();
  clock = 1_000;
  logs = [];
  supported = true;
  state.get.mockReset().mockResolvedValue({ json: '{"n":1}' });
  state.set.mockReset().mockResolvedValue({ bytes: 12 });
  state.remove.mockReset().mockResolvedValue({ bytes: 3 });
  state.keys.mockReset().mockResolvedValue({ keys: ['n'], bytes: 8 });
  stateBytes.mockReset();
  granted = false;
  documentGone = new AbortController();
  // the grant a click left; taking it spends it
  VIEW = { origin: ORIGIN, target: TARGET, takeGesture: () => { const had = granted; granted = false; return had; }, get document() { return documentGone.signal; } };
  closingView = undefined;
  actionsSupported = true;
  actions.sendToChat.mockReset().mockResolvedValue('sent');
  actions.openFile.mockReset().mockResolvedValue('opened');
  actions.model.mockReset().mockResolvedValue({ reply: 'forty-two' });
  actions.toolCall.mockReset().mockResolvedValue({ text: '#1 Broken build' });
  toolCallSettled.mockReset();
  liveDataSupported = true;
  modelCallSettled.mockReset();
  deps = {
    ipcMain: { handle: (channel: string, listener: Handler) => {
      expect(channel).toBe('damocles:artifact-page:call');
      handler = listener;
    } } as unknown as ArtifactBridgeDeps['ipcMain'],
    viewOf: (candidate) => (candidate === (contents as unknown) && !closingView ? VIEW : undefined),
    closingViewOf: (candidate) => (candidate === (contents as unknown) ? closingView : undefined),
    stateSupported: () => supported,
    state,
    stateBytes,
    actionsSupported: () => actionsSupported,
    actions,
    modelCallSettled,
    liveDataSupported: () => liveDataSupported,
    toolCallSettled,
    render: (text) => `rendered: ${text.message}`,
    log: (line) => logs.push(line),
    now: () => clock,
  };
  bridge = installArtifactBridge(deps);
});

const frame = (overrides: Partial<Frame> = {}): Frame => ({ ...contents.mainFrame, ...overrides });
const call = (raw: unknown, senderFrame: Frame | null = frame(), sender: unknown = contents): Promise<ArtifactPageResult> => handler({ sender, senderFrame }, raw);
const get = (key = 'n'): unknown => ({ op: 'state.get', args: [key] });
const nested = (depth: number): string => '['.repeat(depth) + ']'.repeat(depth);
const forwarded = (): number => Object.values(state).reduce((count, fn) => count + fn.mock.calls.length, 0);

describe('the sender', () => {
  it("forwards each call to the tab's fixed host chat on its own core, and passes on the sizes core reports", async () => {
    expect(await call(get())).toEqual({ ok: true, value: '{"n":1}' });
    expect(state.get).toHaveBeenCalledWith(VIEW.target, 'n');
    expect(await call({ op: 'state.set', args: ['n', '2'] })).toEqual({ ok: true });
    expect(state.set).toHaveBeenCalledWith(VIEW.target, 'n', '2');
    expect(await call({ op: 'state.remove', args: ['n'] })).toEqual({ ok: true });
    expect(await call({ op: 'state.keys', args: [] })).toEqual({ ok: true, value: ['n'] });
    expect(stateBytes.mock.calls).toEqual([[VIEW.target, 12], [VIEW.target, 3], [VIEW.target, 8]]);
    state.get.mockResolvedValueOnce(undefined);
    expect(await call(get('gone'))).toEqual({ ok: true });
  });

  it.each([
    ['another webContents', () => call(get(), frame(), new FakeContents()), 'not a live artifact view'],
    ['a destroyed view', () => { contents.destroyed = true; return call(get()); }, 'not a live artifact view'],
    ['a frame that navigated away (null)', () => call(get(), null), 'a frame that is gone'],
    ['a detached frame', () => call(get(), frame({ detached: true })), 'a frame that is gone'],
    ['a subframe', () => call(get(), frame({ routingId: 2 })), 'not its main frame'],
    ['a frame of another process', () => call(get(), frame({ processId: 4 })), 'not its main frame'],
    ["another view's origin", () => call(get(), frame({ url: 'damocles-artifact://ffffffffffffffffffffffffffffffff/index.html' })), 'another origin'],
    ['an opaque origin at the view URL', () => call(get(), frame({ origin: 'null' })), 'another origin'],
    ['a blob: document', () => call(get(), frame({ url: `blob:${ORIGIN}/0b4c` })), 'another origin'],
  ])('refuses %s with an answer, not a throw Electron logs, logging neither the URL nor the token', async (_name, send, reason) => {
    expect(await send()).toEqual({ ok: false, error: 'unavailable' });
    expect(forwarded()).toBe(0);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain(reason);
    expect(logs[0]).not.toContain(TOKEN);
  });

  it('answers a call its document sent before a reload replaced it unavailable, and serves the new document', async () => {
    const replaced = frame({ detached: true });
    contents.mainFrame.routingId = 2;
    expect(await call(get(), replaced)).toEqual({ ok: false, error: 'unavailable' });
    expect(logs).toEqual([expect.stringContaining('a frame that is gone')]);
    expect(await call(get())).toEqual({ ok: true, value: '{"n":1}' });
    expect(state.get).toHaveBeenCalledOnce();
  });

  it("checks the sender before the payload: a refused sender's malformed call answers unavailable, not invalid", async () => {
    expect(await call({ op: 'state.get', args: [] }, frame({ routingId: 2 }))).toEqual({ ok: false, error: 'unavailable' });
    expect(logs).toEqual([expect.stringContaining('not its main frame')]);
  });

  it("takes no click and runs no action for a refused sender's action call", async () => {
    granted = true;
    expect(await call({ op: 'chat.send', args: ['hi'] }, frame({ routingId: 2 }))).toEqual({ ok: false, error: 'unavailable' });
    expect(granted).toBe(true);
    expect(Object.values(actions).every((action) => action.mock.calls.length === 0)).toBe(true);
  });

  it("charges a refused sender's calls to no rate bucket", async () => {
    for (let index = 0; index < 60; index++) await call(get(), frame({ routingId: 2 }));
    for (let index = 0; index < 50; index++) expect(await call(get())).toEqual({ ok: true, value: '{"n":1}' });
  });

  it('accepts a call while the document is still loading, before dom-ready', async () => {
    // nothing but the committed main frame and its origin is asked of the sender
    expect(await call(get())).toEqual({ ok: true, value: '{"n":1}' });
  });
});

describe('the call', () => {
  it.each([
    ['too few tool call arguments', { op: 'tools.call', args: ['hi'] }],
    ['an op the page never has', { op: 'state.clear', args: [] }],
    ['a prototype key as the call', { op: 'constructor', args: [] }],
    ['too few arguments', { op: 'state.set', args: ['n'] }],
    ['too many arguments', { op: 'state.keys', args: ['n'] }],
    ['a number key', { op: 'state.get', args: [1] }],
    ['an object value', { op: 'state.set', args: ['n', { v: 1 }] }],
    ['args that are not an array', { op: 'state.get', args: 'n' }],
    ['an extra field', { op: 'state.get', args: ['n'], extra: 1 }],
    ['no object', 'state.get'],
    ['null', null],
    ['an empty key', get('')],
    ['a key past 1024 characters', get('k'.repeat(1025))],
    ['a key with a control character', get('a\u0000b')],
    ['a value nested 33 deep', { op: 'state.set', args: ['n', nested(33)] }],
    // a structured clone keeps an array's holes
    ['a hole for the value', { op: 'state.set', args: Object.assign(['n'], { length: 2 }) }],
  ])('answers invalid to %s and forwards nothing', async (_name, raw) => {
    expect(await call(raw)).toEqual({ ok: false, error: 'invalid' });
    expect(forwarded()).toBe(0);
  });

  it('answers quotaExceeded to a set whose key and value alone pass the quota, and forwards one that fits', async () => {
    // the key's 3 bytes and the value's 2 quotes count
    expect(await call({ op: 'state.set', args: ['big', `"${'x'.repeat(STATE_QUOTA_BYTES - 4)}"`] })).toEqual({ ok: false, error: 'quotaExceeded' });
    // UTF-8 bytes count, not characters; a refused set is charged its write bytes too
    clock += 1_000;
    expect(await call({ op: 'state.set', args: ['big', `"${'é'.repeat((STATE_QUOTA_BYTES - 4) / 2)}"`] })).toEqual({ ok: false, error: 'quotaExceeded' });
    expect(forwarded()).toBe(0);
    clock += 1_000;
    expect(await call({ op: 'state.set', args: ['big', `"${'x'.repeat(STATE_QUOTA_BYTES - 5)}"`] })).toEqual({ ok: true });
    expect(await call({ op: 'state.set', args: ['n', nested(32)] })).toEqual({ ok: true });
    expect(state.set).toHaveBeenCalledTimes(2);
  });

  it("maps core's quotaExceeded onto the answer, and changes no size", async () => {
    state.set.mockResolvedValueOnce('quotaExceeded');
    expect(await call({ op: 'state.set', args: ['n', '1'] })).toEqual({ ok: false, error: 'quotaExceeded' });
    expect(stateBytes).not.toHaveBeenCalled();
  });

  it('answers unavailable, asking nothing, while the host serves no saved state', async () => {
    supported = false;
    expect(await call(get())).toEqual({ ok: false, error: 'unavailable' });
    expect(forwarded()).toBe(0);
  });

  it("answers unavailable when core refuses, logging the artifact and never the key or value", async () => {
    state.set.mockRejectedValueOnce(new Error('The chat may not open this artifact'));
    expect(await call({ op: 'state.set', args: ['secret-key', '"secret value"'] })).toEqual({ ok: false, error: 'unavailable' });
    expect(logs).toEqual([`[artifacts] state.set of artifact ${ARTIFACT} failed: The chat may not open this artifact`]);
  });
});

describe('the rate', () => {
  it('lets a burst of 50 calls through, refills 20 a second, and logs the first overflow once', async () => {
    for (let index = 0; index < 50; index++) expect(await call(get())).toEqual({ ok: true, value: '{"n":1}' });
    for (let index = 0; index < 5; index++) expect(await call(get())).toEqual({ ok: false, error: 'rateLimited' });
    expect(state.get).toHaveBeenCalledTimes(50);
    clock += 1_000;
    for (let index = 0; index < 20; index++) expect((await call(get())).ok).toBe(true);
    expect(await call(get())).toEqual({ ok: false, error: 'rateLimited' });
    expect(logs).toEqual([`[artifacts] the page of artifact ${ARTIFACT} passed its saved state call rate; its calls are refused until it slows`]);
  });

  it("refuses a set past the drained buckets before scanning its text, so a flood costs main no scan", async () => {
    for (let index = 0; index < 50; index++) await call(get());
    vi.mocked(stateEntryBytes).mockClear();
    vi.mocked(jsonDepthWithin).mockClear();
    expect(await call({ op: 'state.set', args: ['k', `"${'x'.repeat(STATE_QUOTA_BYTES - 3)}"`] })).toEqual({ ok: false, error: 'rateLimited' });
    expect(stateEntryBytes).not.toHaveBeenCalled();
    expect(jsonDepthWithin).not.toHaveBeenCalled();
  });

  it('lets 10 MiB of writes through a second', async () => {
    const half = { op: 'state.set', args: ['k', `"${'x'.repeat(STATE_QUOTA_BYTES - 3)}"`] };
    expect((await call(half)).ok).toBe(true);
    expect((await call(half)).ok).toBe(true);
    expect(await call(half)).toEqual({ ok: false, error: 'rateLimited' });
    expect(await call(get())).toEqual({ ok: true, value: '{"n":1}' });
    clock += 500;
    expect((await call(half)).ok).toBe(true);
  });

  it("drops a view's buckets when its webContents is destroyed", async () => {
    for (let index = 0; index < 51; index++) await call(get());
    expect(await call(get())).toEqual({ ok: false, error: 'rateLimited' });
    contents.emit('destroyed');
    expect(await call(get())).toEqual({ ok: true, value: '{"n":1}' });
  });
});

describe('a closing view', () => {
  const close = (state = true): void => {
    closingView = { origin: ORIGIN, target: TARGET, state };
  };
  const others = [
    { op: 'chat.send', args: ['hi'] },
    { op: 'openFile', args: ['a.ts', 1] },
    { op: 'model.complete', args: ['p', null, null] },
    { op: 'tools.call', args: ['ForgeIssues', '{}'] },
  ];
  const acted = (): number => Object.values(actions).reduce((count, fn) => count + fn.mock.calls.length, 0);

  it("runs its page's saved state calls with a live view's checks, on its tab's host chat", async () => {
    close();
    expect(await call(get())).toEqual({ ok: true, value: '{"n":1}' });
    expect(await call({ op: 'state.set', args: ['n', '2'] })).toEqual({ ok: true });
    expect(state.set).toHaveBeenCalledWith(TARGET, 'n', '2');
    expect(await call({ op: 'state.remove', args: ['n'] })).toEqual({ ok: true });
    expect(await call({ op: 'state.keys', args: [] })).toEqual({ ok: true, value: ['n'] });
    expect(await call(get(''))).toEqual({ ok: false, error: 'invalid' });
    // at quit core stops before the window's views close
    state.set.mockRejectedValueOnce(new Error('Damocles Core stopped'));
    expect(await call({ op: 'state.set', args: ['n', '3'] })).toEqual({ ok: false, error: 'unavailable' });
    supported = false;
    expect(await call(get())).toEqual({ ok: false, error: 'unavailable' });
  });

  it('answers every other call unavailable, past any rate, and asks its core nothing', async () => {
    close();
    for (const raw of [...others, ...others]) expect(await call(raw)).toEqual({ ok: false, error: 'unavailable' });
    expect(acted()).toBe(0);
  });

  it('answers its saved state calls unavailable once a clear of its artifact started', async () => {
    close(false);
    for (const raw of [get(), { op: 'state.set', args: ['n', '1'] }, { op: 'state.remove', args: ['n'] }, { op: 'state.keys', args: [] }]) {
      expect(await call(raw)).toEqual({ ok: false, error: 'unavailable' });
    }
    expect(forwarded()).toBe(0);
  });

  it("refuses a call from a frame other than its main frame, and any from its destroyed webContents, as a live view's", async () => {
    close();
    expect(await call(get(), frame({ routingId: 2 }))).toEqual({ ok: false, error: 'unavailable' });
    contents.destroyed = true;
    expect(await call(get())).toEqual({ ok: false, error: 'unavailable' });
    expect(forwarded()).toBe(0);
    expect(logs).toEqual([
      `[artifacts] refused a page call from webContents 7 of artifact ${ARTIFACT}: not its main frame`,
      '[artifacts] refused a page call from webContents 7: not a live artifact view',
    ]);
  });
});

describe("a check page's saved state snapshot", () => {
  const snapshots = new Map<string, readonly (readonly [string, string])[]>();
  let ask: (senderFrame?: Frame | null) => unknown;
  beforeEach(() => {
    snapshots.clear();
    snapshots.set(ORIGIN, [['n', '1']]);
    installCheckStateSnapshot({
      ipcMain: { handle: (channel: string, listener: (event: unknown) => unknown) => {
        expect(channel).toBe('damocles:artifact-page:check-state');
        ask = (senderFrame = frame()) => listener({ sender: contents, senderFrame });
      } } as unknown as ArtifactBridgeDeps['ipcMain'],
      snapshotOf: (origin) => snapshots.get(origin),
      log: (line) => logs.push(line),
    });
  });

  it("answers its run's snapshot to the page's main frame on the page's origin only, and null, never a throw, to any other", () => {
    expect(ask()).toEqual([['n', '1']]);
    expect(ask(frame({ routingId: 9 }))).toBeNull();
    expect(ask(frame({ origin: 'damocles-artifact://ffffffffffffffffffffffffffffffff' }))).toBeNull();
    expect(ask(frame({ detached: true }))).toBeNull();
    expect(ask(null)).toBeNull();
    contents.mainFrame.url = 'about:blank';
    expect(ask(frame())).toBeNull();
    expect(logs).toEqual([
      expect.stringContaining('not its main frame'),
      expect.stringContaining('another origin'),
      expect.stringContaining('a frame that is gone'),
      expect.stringContaining('a frame that is gone'),
      expect.stringContaining('not a live artifact view'),
    ]);
    expect(logs.join('\n')).not.toContain(TOKEN);
  });
});

describe('readStateSnapshot', () => {
  it('reads every key through stateGet, at most 32 at once, leaving out one removed between the two calls', async () => {
    const keys = Array.from({ length: 70 }, (_, index) => `k${index}`);
    let inFlight = 0;
    let most = 0;
    const calls = {
      keys: vi.fn(async () => ({ keys, bytes: 0 })),
      get: vi.fn(async (_target: unknown, key: string) => {
        most = Math.max(most, ++inFlight);
        await Promise.resolve();
        inFlight--;
        return key === 'k3' ? undefined : { json: `"${key}"` };
      }),
    };
    const entries = await readStateSnapshot(calls, VIEW.target, new AbortController().signal);
    expect(entries).toHaveLength(69);
    expect(entries[0]).toEqual(['k0', '"k0"']);
    expect(entries.map(([key]) => key)).not.toContain('k3');
    expect(calls.get).toHaveBeenCalledWith(VIEW.target, 'k69');
    expect(most).toBe(32);
  });

  it('stops once its request is aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('Stopped'));
    const calls = { keys: async () => ({ keys: ['a'], bytes: 4 }), get: vi.fn() };
    await expect(readStateSnapshot(calls, VIEW.target, controller.signal)).rejects.toThrow('Stopped');
    expect(calls.get).not.toHaveBeenCalled();
  });
});

describe('requestStateSnapshot', () => {
  const signal = new AbortController().signal;
  const calls = () => ({ keys: vi.fn(async () => ({ keys: ['a'], bytes: 4 })), get: vi.fn(async () => ({ json: '1' })) });

  it('takes the snapshot the core sent with the request and asks it nothing', async () => {
    const state = calls();
    const sent = [['rows', '["a"]']] as const;
    expect(await requestStateSnapshot(sent, state, VIEW.target, signal)).toBe(sent);
    expect(await requestStateSnapshot([], state, VIEW.target, signal)).toEqual([]);
    expect(state.keys).not.toHaveBeenCalled();
    expect(state.get).not.toHaveBeenCalled();
  });

  it('reads the state key by key from a core that sent none, and reads none from a core without saved state', async () => {
    const state = calls();
    expect(await requestStateSnapshot(undefined, state, VIEW.target, signal)).toEqual([['a', '1']]);
    expect(state.keys).toHaveBeenCalledWith(VIEW.target);
    expect(await requestStateSnapshot(undefined, undefined, VIEW.target, signal)).toEqual([]);
  });
});

describe('page actions', () => {
  const send = (text = 'hello'): unknown => ({ op: 'chat.send', args: [text] });
  const open = (path = 'src/x.ts', line = 42): unknown => ({ op: 'openFile', args: [path, line] });
  const complete = (prompt = 'Sum 40 and 2', system: string | null = null, maxTokens: number | null = null): unknown => ({ op: 'model.complete', args: [prompt, system, maxTokens] });
  // a click a second after the last call, so the actions' bucket has one to spend
  const click = (): void => {
    clock += 1_000;
    granted = true;
  };
  const acted = (): number => Object.values(actions).reduce((count, fn) => count + fn.mock.calls.length, 0);

  it("refuses each action that no click or key in the shown page came before, asking the core nothing", async () => {
    for (const raw of [send(), open(), complete()]) expect(await call(raw)).toEqual({ ok: false, error: 'noGesture' });
    expect(acted()).toBe(0);
    expect(logs).toHaveLength(3);
    expect(logs.join('\n')).not.toContain('hello');
  });

  it("sends one call per click to the tab's fixed host chat, and maps the core's answers", async () => {
    click();
    expect(await call(send())).toEqual({ ok: true });
    expect(actions.sendToChat).toHaveBeenCalledWith(TARGET, 'hello');
    expect(await call(send())).toEqual({ ok: false, error: 'noGesture' });
    click();
    expect(await call(open())).toEqual({ ok: true });
    expect(actions.openFile).toHaveBeenCalledWith(TARGET, 'src/x.ts', 42);
    click();
    actions.sendToChat.mockResolvedValueOnce('composer');
    expect(await call(send())).toEqual({ ok: true });
    click();
    actions.openFile.mockResolvedValueOnce('refused');
    expect(await call(open('../../etc/passwd'))).toEqual({ ok: false, error: 'refused' });
    click();
    actions.sendToChat.mockResolvedValueOnce('refused');
    expect(await call(send())).toEqual({ ok: false, error: 'refused' });
  });

  it('forwards a model call with only the fields the page gave, and answers the reply whole or the refusal', async () => {
    click();
    expect(await call(complete())).toEqual({ ok: true, value: 'forty-two' });
    expect(actions.model).toHaveBeenCalledWith(TARGET, { prompt: 'Sum 40 and 2' }, documentGone.signal);
    click();
    await call(complete('p', 'Be brief.', 99));
    expect(actions.model).toHaveBeenLastCalledWith(TARGET, { prompt: 'p', system: 'Be brief.', maxTokens: 99 }, documentGone.signal);
    for (const refusal of ['denied', 'refused', 'failed', 'timeout'] as const) {
      click();
      actions.model.mockResolvedValueOnce({ refused: refusal });
      expect(await call(complete())).toEqual({ ok: false, error: refusal });
    }
    expect(modelCallSettled).toHaveBeenCalledTimes(6);
  });

  it('answers unavailable, taking no click, while the host lacks artifacts.actions', async () => {
    actionsSupported = false;
    click();
    expect(await call(send())).toEqual({ ok: false, error: 'unavailable' });
    expect(granted).toBe(true);
    expect(acted()).toBe(0);
  });

  it('answers unavailable when the core fails, logging the artifact and never the text', async () => {
    click();
    actions.sendToChat.mockRejectedValueOnce(new Error('The chat may not open this artifact'));
    expect(await call(send('secret page text'))).toEqual({ ok: false, error: 'unavailable' });
    expect(logs).toEqual([`[artifacts] chat.send of artifact ${ARTIFACT} failed: The chat may not open this artifact`]);
  });

  it.each([
    ['text past 16 KiB of UTF-8', send('é'.repeat(8 * 1024 + 1))],
    ['an empty path', open('')],
    ['a path past 4096 characters', open('a'.repeat(4097))],
    ['line 0', open('a', 0)],
    ['a line past 10^7', open('a', 10_000_001)],
    ['a fractional line', open('a', 1.5)],
    ['a string line', { op: 'openFile', args: ['a', '3'] }],
    ['a prompt past 64 KiB', complete('x'.repeat(64 * 1024 + 1))],
    ['a system text past 8 KiB', complete('p', 'x'.repeat(8 * 1024 + 1))],
    ['maxTokens 0', complete('p', null, 0)],
    ['maxTokens past 2^31', complete('p', null, 2 ** 31 + 1)],
    ['a model call missing its nulls', { op: 'model.complete', args: ['p'] }],
    ['an undefined system', { op: 'model.complete', args: ['p', undefined, null] }],
    ['arguments past 256 KiB', send('x'.repeat(256 * 1024 + 1))],
  ])('answers invalid to %s, keeping the click', async (_name, raw) => {
    click();
    expect(await call(raw)).toEqual({ ok: false, error: 'invalid' });
    expect(granted).toBe(true);
    expect(acted()).toBe(0);
  });

  it('lets a burst of 5 actions through, refills 1 a second, and keeps the saved state bucket apart', async () => {
    for (let index = 0; index < 5; index++) {
      granted = true;
      expect(await call(send())).toEqual({ ok: true });
    }
    granted = true;
    expect(await call(send())).toEqual({ ok: false, error: 'rateLimited' });
    expect(await call(get())).toEqual({ ok: true, value: '{"n":1}' });
    clock += 1_000;
    expect(await call(send())).toEqual({ ok: true });
    granted = true;
    expect(await call(send())).toEqual({ ok: false, error: 'rateLimited' });
  });
});

describe('model calls in flight', () => {
  const complete = (): unknown => ({ op: 'model.complete', args: ['p', null, null] });
  const click = (): void => {
    granted = true;
  };

  it('refuses a second model call of the artifact while one runs, whichever view asks, and takes the next after it settled', async () => {
    let finish!: (answer: unknown) => void;
    actions.model.mockReturnValueOnce(new Promise((resolve) => {
      finish = resolve;
    }));
    click();
    const first = call(complete());
    await vi.waitFor(() => expect(actions.model).toHaveBeenCalledOnce());
    expect(bridge.modelCall('ssh:box', ARTIFACT)).toEqual({ contents, target: TARGET });
    click();
    expect(await call(complete())).toEqual({ ok: false, error: 'busy' });
    expect(actions.model).toHaveBeenCalledOnce();
    finish({ reply: 'done' });
    expect(await first).toEqual({ ok: true, value: 'done' });
    expect(bridge.modelCall('ssh:box', ARTIFACT)).toBeUndefined();
    expect(modelCallSettled).toHaveBeenCalledWith({ contents, target: TARGET });
    click();
    expect(await call(complete())).toEqual({ ok: true, value: 'forty-two' });
  });

  it("answers cancelled once the page's document went (navigation, view destroyed, tab closed), and frees the artifact", async () => {
    actions.model.mockImplementationOnce((_target: unknown, _request: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    click();
    const pending = call(complete());
    await vi.waitFor(() => expect(actions.model).toHaveBeenCalledOnce());
    documentGone.abort();
    expect(await pending).toEqual({ ok: false, error: 'cancelled' });
    expect(bridge.modelCall('ssh:box', ARTIFACT)).toBeUndefined();
    expect(logs).toEqual([]);
  });
});

describe('tool calls', () => {
  const tool = (name = 'ForgeIssues', input = '{"state":"open"}'): unknown => ({ op: 'tools.call', args: [name, input] });

  it("forwards a tool call without a click to the tab's fixed host chat, with a call id, and answers its text", async () => {
    expect(await call(tool())).toEqual({ ok: true, value: { text: '#1 Broken build', isError: false } });
    const [target, callId, name, input, signal] = actions.toolCall.mock.calls[0]!;
    expect([target, name, input, signal]).toEqual([TARGET, 'ForgeIssues', '{"state":"open"}', documentGone.signal]);
    expect(callId).toMatch(/^[0-9a-f-]{36}$/);
    expect(toolCallSettled).toHaveBeenCalledWith({ callId, contents, target: TARGET });
    expect(bridge.toolCall(callId as string)).toBeUndefined();
    clock += 1_000;
    actions.toolCall.mockResolvedValueOnce({ text: 'not found', isError: true });
    expect(await call(tool())).toEqual({ ok: true, value: { text: 'not found', isError: true } });
  });

  it("answers core's refusal with its text in the app's language", async () => {
    actions.toolCall.mockResolvedValueOnce({ refused: { message: 'Permission denied by a rule in your Damocles settings' } });
    expect(await call(tool())).toEqual({ ok: false, error: 'refused', message: 'rendered: Permission denied by a rule in your Damocles settings' });
  });

  it('answers unavailable, asking nothing, while the host lacks artifacts.liveData', async () => {
    liveDataSupported = false;
    expect(await call(tool())).toEqual({ ok: false, error: 'unavailable' });
    expect(actions.toolCall).not.toHaveBeenCalled();
  });

  it.each([
    ['an input past 64 KiB of UTF-8', tool('ForgeIssues', `{"q":"${'é'.repeat(32 * 1024)}"}`)],
    ['an input that is no object', tool('ForgeIssues', '[1]')],
    ['an input nested past 32', tool('ForgeIssues', `{"q":${nested(32)}}`)],
    ['an empty name', tool('')],
    ['a name past 128 characters', tool('n'.repeat(129))],
    ['a missing input', { op: 'tools.call', args: ['ForgeIssues'] }],
    ['an object input', { op: 'tools.call', args: ['ForgeIssues', {}] }],
  ])('answers invalid to %s', async (_name, raw) => {
    expect(await call(raw)).toEqual({ ok: false, error: 'invalid' });
    expect(actions.toolCall).not.toHaveBeenCalled();
  });

  it('keeps at most 4 tool calls of a view in flight, and takes the next once one settled', async () => {
    const finishes: Array<(answer: unknown) => void> = [];
    actions.toolCall.mockImplementation(() => new Promise((resolve) => finishes.push(resolve)));
    const running = Array.from({ length: 4 }, () => {
      clock += 1_000;
      return call(tool());
    });
    await vi.waitFor(() => expect(actions.toolCall).toHaveBeenCalledTimes(4));
    clock += 1_000;
    expect(await call(tool())).toEqual({ ok: false, error: 'busy' });
    expect(bridge.toolCall(actions.toolCall.mock.calls[0]![1] as string)).toEqual({ callId: actions.toolCall.mock.calls[0]![1], contents, target: TARGET });
    finishes[0]!({ text: 'one' });
    expect(await running[0]).toEqual({ ok: true, value: { text: 'one', isError: false } });
    clock += 1_000;
    const fifth = call(tool());
    await vi.waitFor(() => expect(actions.toolCall).toHaveBeenCalledTimes(5));
    for (const finish of finishes.slice(1)) finish({ text: 'x' });
    await Promise.all([...running, fifth]);
  });

  it('spends the other calls bucket, a burst of 5 refilled 1 a second', async () => {
    for (let index = 0; index < 5; index++) expect(await call(tool())).toMatchObject({ ok: true });
    expect(await call(tool())).toEqual({ ok: false, error: 'rateLimited' });
    clock += 1_000;
    expect(await call(tool())).toMatchObject({ ok: true });
  });

  it("answers cancelled once the page's document went, and logs nothing of the call", async () => {
    actions.toolCall.mockImplementationOnce((_target: unknown, _callId: unknown, _name: unknown, _input: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    const pending = call(tool('ForgeIssues', '{"q":"secret"}'));
    await vi.waitFor(() => expect(actions.toolCall).toHaveBeenCalledOnce());
    documentGone.abort();
    expect(await pending).toEqual({ ok: false, error: 'cancelled' });
    expect(toolCallSettled).toHaveBeenCalledOnce();
    expect(logs).toEqual([]);
  });

  it('answers unavailable when the core fails, logging the artifact and never the input', async () => {
    actions.toolCall.mockRejectedValueOnce(new Error('The chat may not open artifact'));
    expect(await call(tool('ForgeIssues', '{"q":"secret"}'))).toEqual({ ok: false, error: 'unavailable' });
    expect(logs).toEqual([`[artifacts] tools.call of artifact ${ARTIFACT} failed: The chat may not open artifact`]);
  });
});
