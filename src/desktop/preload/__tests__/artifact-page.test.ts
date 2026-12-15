import * as vm from 'node:vm';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { STATE_QUOTA_BYTES } from '../../../shared/artifact-page-api';
import { installArtifactBridge } from '../../main/artifacts/artifact-bridge';

const H = vi.hoisted(() => ({
  script: undefined as undefined | { func: (...args: unknown[]) => unknown; args: unknown[] },
  invoke: undefined as unknown as ReturnType<typeof import('vitest').vi.fn>,
}));

vi.mock('electron', async () => {
  const { vi: hoistedVi } = await import('vitest');
  H.invoke = hoistedVi.fn();
  return {
    contextBridge: {
      executeInMainWorld: (script: typeof H.script) => { H.script = script; },
      exposeInMainWorld: () => { throw new Error('the API is built in the page world'); },
    },
    ipcRenderer: { invoke: H.invoke },
  };
});

interface PageApi {
  readonly version: number;
  readonly state: {
    get(key: unknown): Promise<unknown>;
    set(key: unknown, value: unknown): Promise<void>;
    remove(key: unknown): Promise<void>;
    keys(): Promise<unknown>;
  };
  readonly chat: { send(text: unknown): Promise<void> };
  readonly openFile: (path: unknown, line?: unknown) => Promise<void>;
  readonly model: { complete(request: unknown): Promise<string> };
  readonly tools: { call(name: unknown, input: unknown): Promise<{ readonly text: string; readonly isError: boolean }> };
}

// The page's world: a fresh realm that runs the preload's function from its source text, as executeInMainWorld does, so a
// reference to anything outside the function's body fails here too. Node's vm realms have no DOMException, so the page's
// stands in.
let page: vm.Context & { damocles: PageApi };
let pageWorld: { readonly TypeError: TypeErrorConstructor; readonly Error: ErrorConstructor; readonly Object: ObjectConstructor };
let api: PageApi;

beforeAll(async () => {
  await import('../artifact-page');
  page = vm.createContext({ DOMException }) as typeof page;
  const func = vm.runInContext(`(${H.script!.func.toString()})`, page) as (...args: unknown[]) => void;
  func(...H.script!.args);
  api = page.damocles;
  pageWorld = vm.runInContext('({ TypeError, Error, Object })', page) as typeof pageWorld;
});

beforeEach(() => {
  H.invoke.mockReset();
  H.invoke.mockResolvedValue({ ok: true });
});

const nested = (depth: number): unknown => (depth === 0 ? 1 : [nested(depth - 1)]);

describe('window.damocles', () => {
  it('is exactly version, the four state calls, the three actions and the tool call, frozen to the last function, on a property the page cannot replace', () => {
    expect(api.version).toBe(1);
    expect(Object.keys(api)).toEqual(['version', 'state', 'chat', 'openFile', 'model', 'tools']);
    expect(Object.keys(api.state)).toEqual(['get', 'set', 'remove', 'keys']);
    expect(Object.keys(api.chat)).toEqual(['send']);
    expect(Object.keys(api.model)).toEqual(['complete']);
    expect(Object.keys(api.tools)).toEqual(['call']);
    for (const part of [api, api.state, ...Object.values(api.state), api.chat, api.chat.send, api.openFile, api.model, api.model.complete, api.tools, api.tools.call]) expect(pageWorld.Object.isFrozen(part)).toBe(true);
    expect(vm.runInContext('Object.getOwnPropertyDescriptor(globalThis, "damocles")', page)).toMatchObject({ writable: false, configurable: false });
    expect(vm.runInContext('damocles.state.get = null; damocles.extra = 1; delete globalThis.damocles; [typeof damocles.state.get, damocles.extra]', page)).toEqual(['function', undefined]);
  });

  it('holds no channel name, ipcRenderer or Node object the page could read', () => {
    const source = String(H.script!.func);
    expect(source).not.toContain('damocles:artifact-page');
    expect(source).not.toMatch(/ipcRenderer|require|process/);
    expect(vm.runInContext('[typeof ipcRenderer, typeof require, typeof process]', page)).toEqual(['undefined', 'undefined', 'undefined']);
  });
});

describe('state calls', () => {
  it('sends the JSON text made in the page on the one channel, and parses what get answers in the page', async () => {
    await api.state.set('done', { at: [1, 2] });
    expect(H.invoke).toHaveBeenCalledWith('damocles:artifact-page:call', { op: 'state.set', args: ['done', '{"at":[1,2]}'] });
    H.invoke.mockResolvedValue({ ok: true, value: '{"at":[1,2]}' });
    const value = await api.state.get('done');
    expect(value).toEqual({ at: [1, 2] });
    expect(value).toBeInstanceOf(pageWorld.Object);
    H.invoke.mockResolvedValue({ ok: true });
    expect(await api.state.get('missing')).toBeUndefined();
    H.invoke.mockResolvedValue({ ok: true, value: ['done'] });
    expect(await api.state.keys()).toEqual(['done']);
    expect(H.invoke).toHaveBeenLastCalledWith('damocles:artifact-page:call', { op: 'state.keys', args: [] });
    H.invoke.mockResolvedValue({ ok: true });
    expect(await api.state.remove('done')).toBeUndefined();
    expect(H.invoke).toHaveBeenLastCalledWith('damocles:artifact-page:call', { op: 'state.remove', args: ['done'] });
  });

  it('refuses a bad key or a value with no JSON form with the page\'s TypeError, before anything reaches main', async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    const refusals = [
      () => api.state.get(''), () => api.state.get('a'.repeat(1025)), () => api.state.get('tab\there'), () => api.state.get('\u0085'), () => api.state.remove(7),
      () => api.state.set(null, 1), () => api.state.set('k', undefined), () => api.state.set('k', () => 1), () => api.state.set('k', 10n),
      () => api.state.set('k', cyclic), () => api.state.set('k', nested(33)),
    ];
    for (const refusal of refusals) await expect(refusal()).rejects.toBeInstanceOf(pageWorld.TypeError);
    expect(H.invoke).not.toHaveBeenCalled();
    await api.state.set('a'.repeat(1024), nested(32));
    expect(H.invoke).toHaveBeenCalledOnce();
  });

  it("rejects a set past the quota with a DOMException named QuotaExceededError made in the page, before anything reaches main", async () => {
    const refusal = api.state.set('big', 'x'.repeat(STATE_QUOTA_BYTES));
    await expect(refusal).rejects.toBeInstanceOf(DOMException);
    await expect(refusal).rejects.toMatchObject({ name: 'QuotaExceededError', code: 22 });
    // 2 quote bytes and the 3-byte key leave room for this much
    await api.state.set('big', 'é'.repeat((STATE_QUOTA_BYTES - 5) / 2 - 1));
    expect(H.invoke).toHaveBeenCalledOnce();
  });

  it("throws Chromium's QuotaExceededError subclass where the page's world has it, as localStorage does", async () => {
    const withSubclass = vm.createContext({ DOMException }) as vm.Context & { damocles: PageApi };
    vm.runInContext('globalThis.QuotaExceededError = class QuotaExceededError extends DOMException { constructor(message) { super(message, "QuotaExceededError"); } }', withSubclass);
    (vm.runInContext(`(${H.script!.func.toString()})`, withSubclass) as (...args: unknown[]) => void)(...H.script!.args);
    const refusal = withSubclass.damocles.state.set('big', 'x'.repeat(STATE_QUOTA_BYTES));
    await expect(refusal).rejects.toBeInstanceOf(vm.runInContext('QuotaExceededError', withSubclass) as typeof DOMException);
    await expect(refusal).rejects.toMatchObject({ name: 'QuotaExceededError', code: 22 });
  });

  it("maps main's refusals onto the page's errors, and hides why main's invoke failed", async () => {
    H.invoke.mockResolvedValue({ ok: false, error: 'quotaExceeded' });
    await expect(api.state.set('k', 1)).rejects.toMatchObject({ name: 'QuotaExceededError' });
    H.invoke.mockResolvedValue({ ok: false, error: 'invalid' });
    await expect(api.state.get('k')).rejects.toBeInstanceOf(pageWorld.TypeError);
    H.invoke.mockResolvedValue({ ok: false, error: 'rateLimited' });
    await expect(api.state.get('k')).rejects.toThrow('Too many saved state calls');
    H.invoke.mockResolvedValue({ ok: false, error: 'unavailable' });
    await expect(api.state.keys()).rejects.toBeInstanceOf(pageWorld.Error);
    H.invoke.mockRejectedValue(new Error("Error invoking remote method 'damocles:artifact-page:call': Error: No handler registered for 'damocles:artifact-page:call'"));
    const failed = api.state.get('k');
    await expect(failed).rejects.toThrow('Saved state is unavailable.');
    await expect(failed).rejects.not.toThrow(/damocles:/);
  });
});

describe('the rate', () => {
  it('refuses a flood in the preload, sending main only what lets main log the first overflow once', async () => {
    // a minute on, the preload's buckets are full whatever the tests above spent; main's start full
    vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 60_000);
    const mainFrame = { detached: false, processId: 3, routingId: 1, url: 'damocles-artifact://0123456789abcdef0123456789abcdef/index.html', origin: 'damocles-artifact://0123456789abcdef0123456789abcdef' };
    const contents = { id: 1, mainFrame, isDestroyed: () => false, once: () => undefined };
    const logs: string[] = [];
    let handler!: (event: unknown, raw: unknown) => Promise<unknown>;
    installArtifactBridge({
      ipcMain: { handle: (_channel: string, listener: typeof handler) => { handler = listener; } } as never,
      viewOf: () => ({ origin: mainFrame.origin, target: { authority: 'local', panelId: 'chat-1', artifactId: 'c.page' }, takeGesture: () => false, document: new AbortController().signal }),
      closingViewOf: () => undefined,
      stateSupported: () => true,
      state: { get: async () => undefined, set: async () => ({ bytes: 0 }), remove: async () => ({ bytes: 0 }), keys: async () => ({ keys: [], bytes: 0 }) },
      stateBytes: () => undefined,
      actionsSupported: () => false,
      actions: { sendToChat: async () => 'refused', openFile: async () => 'refused', model: async () => ({ refused: 'refused' }), toolCall: async () => ({ text: '' }) },
      modelCallSettled: () => undefined,
      liveDataSupported: () => false,
      toolCallSettled: () => undefined,
      render: (text) => text.message,
      log: (line) => logs.push(line),
    });
    H.invoke.mockImplementation((_channel: string, request: unknown) => handler({ sender: contents, senderFrame: mainFrame }, structuredClone(request)));
    const results = await Promise.allSettled(Array.from({ length: 200 }, () => api.state.get('k')));
    const limited = results.filter((result) => result.status === 'rejected' && String(result.reason).includes('Too many saved state calls'));
    expect(limited).toHaveLength(150);
    expect(H.invoke).toHaveBeenCalledTimes(51);
    expect(logs.filter((line) => line.includes('passed its saved state call rate'))).toHaveLength(1);
    await expect(api.state.get('k')).rejects.toThrow('Too many saved state calls');
    expect(H.invoke).toHaveBeenCalledTimes(51);
    vi.restoreAllMocks();
  });
});

describe('page actions', () => {
  // each test starts a minute after the last, so the preload's action bucket is full
  let clock = performance.now() + 120_000;
  beforeEach(() => {
    clock += 60_000;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
  });

  it('sends chat.send, openFile with its default line and model.complete with nulls for what the page left out', async () => {
    await api.chat.send('hello');
    expect(H.invoke).toHaveBeenLastCalledWith('damocles:artifact-page:call', { op: 'chat.send', args: ['hello'] });
    await api.openFile('src/x.ts');
    expect(H.invoke).toHaveBeenLastCalledWith('damocles:artifact-page:call', { op: 'openFile', args: ['src/x.ts', 1] });
    await api.openFile('src/x.ts', 42);
    expect(H.invoke).toHaveBeenLastCalledWith('damocles:artifact-page:call', { op: 'openFile', args: ['src/x.ts', 42] });
    H.invoke.mockResolvedValue({ ok: true, value: 'forty-two' });
    expect(await api.model.complete({ prompt: 'Sum 40 and 2' })).toBe('forty-two');
    expect(H.invoke).toHaveBeenLastCalledWith('damocles:artifact-page:call', { op: 'model.complete', args: ['Sum 40 and 2', null, null] });
    await api.model.complete({ prompt: 'p', system: 'Be brief.', maxTokens: 64 });
    expect(H.invoke).toHaveBeenLastCalledWith('damocles:artifact-page:call', { op: 'model.complete', args: ['p', 'Be brief.', 64] });
  });

  it("refuses bad arguments with the page's TypeError before anything reaches main", async () => {
    const refusals = [
      () => api.chat.send(7), () => api.chat.send('é'.repeat(8 * 1024 + 1)), () => api.openFile(1), () => api.openFile('a', '3'), () => api.openFile('', 1),
      () => api.openFile('a', 0), () => api.openFile('a', 1.5), () => api.openFile('a'.repeat(4097)), () => api.model.complete('p'), () => api.model.complete(null),
      () => api.model.complete({ prompt: 1 }), () => api.model.complete({ prompt: 'p', system: 1 }), () => api.model.complete({ prompt: 'p', maxTokens: '9' }),
      () => api.model.complete({ prompt: 'x'.repeat(64 * 1024 + 1) }), () => api.model.complete({ prompt: 'p', system: 'x'.repeat(8 * 1024 + 1) }),
      () => api.model.complete({ prompt: 'p', maxTokens: 0 }),
    ];
    for (const refusal of refusals) await expect(refusal()).rejects.toBeInstanceOf(pageWorld.TypeError);
    expect(H.invoke).not.toHaveBeenCalled();
  });

  it("maps main's refusals onto plain errors made in the page, naming no channel", async () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['noGesture', 'This call needs a click or key press in the page first.'],
      ['busy', 'A model call of this page is still running.'],
      ['denied', 'The user denied the model call.'],
      ['refused', 'The chat refused the call.'],
      ['cancelled', 'The call was cancelled.'],
      ['failed', 'The model call failed.'],
      ['timeout', 'The model call timed out.'],
      ['unavailable', 'This call is unavailable.'],
    ];
    for (const [error, message] of cases) {
      clock += 1_000;
      H.invoke.mockResolvedValueOnce({ ok: false, error });
      const refusal = api.model.complete({ prompt: 'p' });
      await expect(refusal).rejects.toBeInstanceOf(pageWorld.Error);
      await expect(refusal).rejects.toThrow(message);
    }
    clock += 1_000;
    H.invoke.mockRejectedValueOnce(new Error("Error invoking remote method 'damocles:artifact-page:call': Error: No handler registered for 'damocles:artifact-page:call'"));
    await expect(api.chat.send('x')).rejects.toThrow('This call is unavailable.');
  });

  it('refuses a sixth action within a second in the preload, keeping saved state calls apart', async () => {
    for (let index = 0; index < 5; index++) await api.chat.send('x');
    await expect(api.chat.send('x')).rejects.toThrow('Too many calls; try again shortly.');
    expect(H.invoke).toHaveBeenCalledTimes(5);
    await api.state.keys();
    expect(H.invoke).toHaveBeenCalledTimes(6);
    clock += 1_000;
    await api.chat.send('x');
    expect(H.invoke).toHaveBeenCalledTimes(7);
  });
});

describe('tool calls', () => {
  let clock = performance.now() + 600_000;
  beforeEach(() => {
    clock += 60_000;
    vi.spyOn(performance, 'now').mockImplementation(() => clock);
  });

  it('sends the name and the input JSON made in the page, and answers a frozen {text, isError} made in the page', async () => {
    H.invoke.mockResolvedValue({ ok: true, value: { text: '#1 Broken build', isError: false } });
    const result = await api.tools.call('ForgeIssues', { state: 'open', limit: 5 });
    expect(H.invoke).toHaveBeenLastCalledWith('damocles:artifact-page:call', { op: 'tools.call', args: ['ForgeIssues', '{"state":"open","limit":5}'] });
    expect(result).toEqual({ text: '#1 Broken build', isError: false });
    expect(result).toBeInstanceOf(pageWorld.Object);
    expect(pageWorld.Object.isFrozen(result)).toBe(true);
    H.invoke.mockResolvedValue({ ok: true, value: { text: 'not found', isError: true } });
    expect(await api.tools.call('mcp__e2e__search', {})).toEqual({ text: 'not found', isError: true });
  });

  it("refuses a bad name or input, past 64 KiB or nested past 32, with the page's TypeError before anything reaches main", async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic['self'] = cyclic;
    const refusals = [
      () => api.tools.call(1, {}), () => api.tools.call('ForgeIssues', undefined), () => api.tools.call('ForgeIssues', null), () => api.tools.call('ForgeIssues', [1]),
      () => api.tools.call('ForgeIssues', 'x'), () => api.tools.call('', {}), () => api.tools.call('n'.repeat(129), {}), () => api.tools.call('ForgeIssues', cyclic),
      () => api.tools.call('ForgeIssues', { q: 'é'.repeat(32 * 1024) }), () => api.tools.call('ForgeIssues', { q: nested(32) }),
    ];
    for (const refusal of refusals) {
      clock += 1_000;
      await expect(refusal()).rejects.toBeInstanceOf(pageWorld.TypeError);
    }
    expect(H.invoke).not.toHaveBeenCalled();
    await expect(api.tools.call('ForgeIssues', { q: 'é'.repeat(32 * 1024) })).rejects.toThrow('The tool name or input is not allowed: the input is one object of at most 64 KiB as JSON.');
    clock += 1_000;
    H.invoke.mockResolvedValue({ ok: true, value: { text: '', isError: false } });
    await api.tools.call('ForgeIssues', { q: 'x'.repeat(64 * 1024 - 8) });
    expect(H.invoke).toHaveBeenCalledOnce();
  });

  it("rejects with main's message for a refusal, and plain errors for the rest", async () => {
    H.invoke.mockResolvedValueOnce({ ok: false, error: 'refused', message: 'Permission denied by a rule in your Damocles settings' });
    await expect(api.tools.call('ForgeIssues', {})).rejects.toThrow('Permission denied by a rule in your Damocles settings');
    clock += 1_000;
    H.invoke.mockResolvedValueOnce({ ok: false, error: 'busy' });
    await expect(api.tools.call('ForgeIssues', {})).rejects.toThrow('Too many tool calls of this page are running; wait for one to finish.');
    clock += 1_000;
    H.invoke.mockResolvedValueOnce({ ok: false, error: 'unavailable' });
    await expect(api.tools.call('ForgeIssues', {})).rejects.toThrow('This call is unavailable.');
  });

  it('shares the other calls bucket with the page actions', async () => {
    H.invoke.mockResolvedValue({ ok: true, value: { text: '', isError: false } });
    for (let index = 0; index < 5; index++) await api.tools.call('ForgeIssues', {});
    await expect(api.chat.send('x')).rejects.toThrow('Too many calls; try again shortly.');
    await expect(api.tools.call('ForgeIssues', {})).rejects.toThrow('Too many calls; try again shortly.');
    expect(H.invoke).toHaveBeenCalledTimes(5);
  });
});
