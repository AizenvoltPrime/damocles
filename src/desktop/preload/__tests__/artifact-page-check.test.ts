import * as vm from 'node:vm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { STATE_QUOTA_BYTES } from '../../../shared/artifact-page-api';
import { ARTIFACT_CHECK_STATE_CHANNEL, ARTIFACT_CHECK_SWITCH, memoryState, parseStateSnapshot } from '../artifact-page-channels';

const H = vi.hoisted(() => ({
  script: undefined as undefined | { func: (...args: unknown[]) => unknown; args: unknown[] },
  invoke: undefined as unknown as ReturnType<typeof import('vitest').vi.fn>,
}));

vi.mock('electron', async () => {
  const { vi: hoistedVi } = await import('vitest');
  H.invoke = hoistedVi.fn();
  return { contextBridge: { executeInMainWorld: (script: typeof H.script) => { H.script = script; } }, ipcRenderer: { invoke: H.invoke } };
});

interface PageApi {
  readonly state: {
    get(key: unknown): Promise<unknown>;
    set(key: unknown, value: unknown): Promise<void>;
    remove(key: unknown): Promise<void>;
    keys(): Promise<unknown>;
  };
  readonly chat: { send(text: unknown): Promise<void> };
  readonly openFile: (path: unknown, line?: unknown) => Promise<void>;
  readonly model: { complete(request: unknown): Promise<string> };
  readonly tools: { call(name: unknown, input: unknown): Promise<unknown> };
}

// The design renderer starts a check's or an export's page with the check switch in its renderer's argv, which the preload
// reads; each import is a fresh page whose snapshot call answers `snapshot`.
const pageApi = async (snapshot: () => Promise<unknown>): Promise<PageApi> => {
  vi.resetModules();
  await import('../artifact-page');
  // after the import, whose electron mock may be a fresh one; the preload asks only at the page's first call
  H.invoke.mockReset();
  H.invoke.mockImplementation(snapshot);
  const page = vm.createContext({ DOMException }) as vm.Context & { damocles: PageApi };
  (vm.runInContext(`(${H.script!.func.toString()})`, page) as (...args: unknown[]) => void)(...H.script!.args);
  return page.damocles;
};
let api: PageApi;
beforeAll(async () => {
  process.argv.push(ARTIFACT_CHECK_SWITCH);
  api = await pageApi(async () => [['filter', '"open"']]);
});
afterAll(() => {
  process.argv.splice(process.argv.indexOf(ARTIFACT_CHECK_SWITCH), 1);
});

describe('window.damocles in check mode', () => {
  it("starts from the snapshot it asks for once, at the first call, and keeps every write in the page's memory", async () => {
    expect(H.invoke).not.toHaveBeenCalled();
    expect(await api.state.keys()).toEqual(['filter']);
    expect(await api.state.get('filter')).toBe('open');
    await api.state.set('done', { at: [1, 2] });
    await api.state.set('filter', 'closed');
    expect(await api.state.get('done')).toEqual({ at: [1, 2] });
    expect(await api.state.keys()).toEqual(['filter', 'done']);
    await api.state.remove('done');
    expect(await api.state.get('done')).toBeUndefined();
    expect(await api.state.get('filter')).toBe('closed');
    // the snapshot's one call, to the design renderer process; no write leaves the page
    expect(H.invoke.mock.calls).toEqual([[ARTIFACT_CHECK_STATE_CHANNEL]]);
  });

  it('applies the same checks and quota as the live page', async () => {
    await expect(api.state.get('')).rejects.toThrow(/not allowed/);
    await api.state.set('big', 'x'.repeat(STATE_QUOTA_BYTES / 2));
    await expect(api.state.set('bigger', 'x'.repeat(STATE_QUOTA_BYTES / 2))).rejects.toMatchObject({ name: 'QuotaExceededError' });
    expect(await api.state.get('bigger')).toBeUndefined();
    await api.state.set('big', 1);
    expect(H.invoke).toHaveBeenCalledTimes(1);
  });

  it('answers every call unavailable when the snapshot does not parse or cannot be read', async () => {
    const junk = await pageApi(async () => [['filter', 7]]);
    await expect(junk.state.keys()).rejects.toThrow('Saved state is unavailable.');
    await expect(junk.state.set('a', 1)).rejects.toThrow('Saved state is unavailable.');
    // main answers a refused sender null
    const refused = await pageApi(async () => null);
    await expect(refused.state.get('a')).rejects.toThrow(/^Saved state is unavailable\.$/);
    const unhandled = await pageApi(async () => {
      throw new Error("Error invoking remote method 'damocles:artifact-page:check-state': Error: No handler registered for 'damocles:artifact-page:check-state'");
    });
    await expect(unhandled.state.get('a')).rejects.toThrow(/^Saved state is unavailable\.$/);
  });
});

describe('page actions in check mode', () => {
  it('answers each unavailable without asking any process', async () => {
    const page = await pageApi(async () => []);
    await expect(page.chat.send('hello')).rejects.toThrow('This call is unavailable.');
    await expect(page.openFile('src/x.ts', 2)).rejects.toThrow('This call is unavailable.');
    await expect(page.model.complete({ prompt: 'p' })).rejects.toThrow('This call is unavailable.');
    await expect(page.tools.call('github.issue', { number: 1 })).rejects.toThrow('This call is unavailable.');
    expect(H.invoke).not.toHaveBeenCalled();
  });
});

describe('memoryState', () => {
  it('counts the seed, and an overwrite and a remove give their bytes back to the quota', () => {
    const half = `"${'x'.repeat(STATE_QUOTA_BYTES / 2)}"`;
    const set = (key: string, json: string) => ({ op: 'state.set' as const, args: [key, json] as [string, string] });
    const store = memoryState([['big', half]]);
    expect(store(set('bigger', half))).toEqual({ ok: false, error: 'quotaExceeded' });
    expect(store(set('big', '1'))).toEqual({ ok: true });
    expect(store(set('bigger', half))).toEqual({ ok: true });
    expect(store({ op: 'state.remove', args: ['bigger'] })).toEqual({ ok: true });
    expect(store(set('big', half))).toEqual({ ok: true });
    expect(store(set('bigger', half))).toEqual({ ok: false, error: 'quotaExceeded' });
    expect(store({ op: 'state.keys', args: [] })).toEqual({ ok: true, value: ['big'] });
  });
});

describe('parseStateSnapshot', () => {
  it('takes distinct keys within the key rules, the depth and the quota, and refuses anything else whole', () => {
    expect(parseStateSnapshot([['a', '1'], ['b', '{"c":[]}']])).toEqual([['a', '1'], ['b', '{"c":[]}']]);
    expect(parseStateSnapshot([])).toEqual([]);
    const bad: unknown[] = [undefined, 'a', [['a']], [['a', '1', 'x']], [['', '1']], [['a\u0000', '1']], [['a', '1'], ['a', '2']], [[1, '1']], [['a', `${'['.repeat(40)}${']'.repeat(40)}`]], [['a', 'x'.repeat(STATE_QUOTA_BYTES)]], [null]];
    for (const snapshot of bad) expect(parseStateSnapshot(snapshot), JSON.stringify(snapshot)?.slice(0, 40)).toBeUndefined();
  });
});
