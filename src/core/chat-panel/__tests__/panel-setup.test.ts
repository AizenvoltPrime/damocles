import { afterEach, describe, expect, it, vi } from 'vitest';
import * as os from 'os';
import * as path from 'path';

vi.mock('../../logger', () => ({ log: vi.fn() }));
vi.mock('../ide-context-manager', () => ({
  IdeContextManager: class {
    refresh(): void {}
    dispose(): void {}
  },
}));

import { LocalizedError, l } from '../../../shared/localized-text';
import type { PanelSettingsSetup } from '../chat-setup';
import { createHarness, folderEntry, makeFakeHost, type Harness } from './panel-manager-harness';
import { folderKey } from '../../workspace-folders/folder-key';
import { createFakeRemoteHost } from '../../../__mocks__/fake-remote-host';

/** A parked or relaunched new chat's setup (ChatSetup): published while it has no stored session, re-applied through the page's handlers. */

const A = path.join(path.resolve(os.tmpdir(), 'pms-root'), 'alpha');
const B = path.join(path.resolve(os.tmpdir(), 'pms-root'), 'beta');
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

let h: Harness;
afterEach(() => h.dispose());

describe('PanelManager chat setup', () => {
  it('names the pending opt-in and the chat\'s own settings while the chat has no stored session, and nothing once it has one', async () => {
    const settings: PanelSettingsSetup = { model: 'anthropic/claude-opus-4-1', effort: 'high', thinkingDisabled: true };
    h = createHarness([folderEntry(A)], { panelSettings: () => settings });
    const panelId = await h.manager.initializeHost(makeFakeHost());
    vi.spyOn(h.manager.worktrees, 'optInOf').mockReturnValue({ startRef: 'refs/heads/main', bringChanges: false });

    expect(h.manager.setupOf(panelId)).toEqual({ worktreeOptIn: { startRef: 'refs/heads/main', bringChanges: false }, ...settings });
    h.sessions[0]!.storedId = 'stored-1';
    expect(h.manager.setupOf(panelId)).toBeUndefined();
  });

  it('names no setup for a chat that chose nothing of its own', async () => {
    h = createHarness([folderEntry(A)], { panelSettings: () => ({}) });
    const panelId = await h.manager.initializeHost(makeFakeHost());
    expect(h.manager.setupOf(panelId)).toBeUndefined();
  });

  it('re-applies the opt-in, then the model through the page\'s own handler, the effort and the thinking, in that order', async () => {
    const order: string[] = [];
    h = createHarness([folderEntry(A)], {
      handleWebviewMessage: async (message) => void order.push(JSON.stringify(message)),
      setPanelEffort: (_panelId, model, effort) => void order.push(`effort ${effort} for ${model}`),
    });
    const host = makeFakeHost();
    const panelId = await h.manager.initializeHost(host);
    order.length = 0;
    const setOptIn = vi.spyOn(h.manager.worktrees, 'setOptIn').mockImplementation(async () => { order.push('setOptIn'); });

    const refused = await h.manager.restoreSetup(panelId, { worktreeOptIn: { startRef: 'refs/heads/main', bringChanges: true }, model: 'openai/gpt-5', effort: 'low', thinkingDisabled: false });

    expect(refused).toEqual([]);
    expect(setOptIn).toHaveBeenCalledWith(panelId, { startRef: 'refs/heads/main', bringChanges: true });
    expect(order).toEqual([
      'setOptIn',
      JSON.stringify({ type: 'setActiveModel', model: 'openai/gpt-5' }),
      'effort low for openai/gpt-5',
      JSON.stringify({ type: 'setPanelThinkingDisabled', disabled: false }),
    ]);
    expect(h.routed.every(({ panelId: routedTo }) => routedTo === panelId)).toBe(true);
    expect(host.posted.filter((message) => message.type === 'notification')).toEqual([]);
  });

  // The page's handler asks the session, which keeps the chat's model and tells the user when pi no longer serves it (pi-session.test.ts).
  it('asks for a saved model before the page is ready, and applies the rest whatever the switch does', async () => {
    const efforts: string[] = [];
    h = createHarness([folderEntry(A)], { setPanelEffort: (_panelId, model, effort) => void efforts.push(`${effort} for ${model}`) });
    const panelId = await h.manager.initializeHost(makeFakeHost());
    const routedBefore = h.routed.length;
    expect(await h.manager.restoreSetup(panelId, { model: 'retired-model-9', effort: 'high', thinkingDisabled: true })).toEqual([]);
    expect(h.routed.slice(routedBefore).map(({ message }) => message)).toEqual([
      { type: 'setActiveModel', model: 'retired-model-9' },
      { type: 'setPanelThinkingDisabled', disabled: true },
    ]);
    expect(efforts).toEqual(['high for retired-model-9']);
  });

  it('keys a saved effort to the model the chat runs when the setup names no model of its own', async () => {
    const efforts: string[] = [];
    h = createHarness([folderEntry(A)], { activeModel: () => 'anthropic/claude-sonnet-4-5', setPanelEffort: (_panelId, model, effort) => void efforts.push(`${effort} for ${model}`) });
    const panelId = await h.manager.initializeHost(makeFakeHost());
    await h.manager.restoreSetup(panelId, { effort: 'medium' });
    expect(efforts).toEqual(['medium for anthropic/claude-sonnet-4-5']);
  });

  it('shows a refused effort in the chat once its page is ready, answers it and still applies the rest', async () => {
    const reason = l('Effort "{0}" is not supported by model "{1}"', 'max', 'openai/gpt-5');
    h = createHarness([folderEntry(A)], { setPanelEffort: () => { throw new LocalizedError(reason); } });
    const host = makeFakeHost();
    const panelId = await h.manager.initializeHost(host);
    const routedBefore = h.routed.length;

    const refused = await h.manager.restoreSetup(panelId, { model: 'openai/gpt-5', effort: 'max', thinkingDisabled: false });

    expect(refused).toEqual([{ setting: 'effort', reason }]);
    expect(h.routed.slice(routedBefore).map(({ message }) => message.type)).toEqual(['setActiveModel', 'setPanelThinkingDisabled']);
    expect(host.posted.filter((message) => message.type === 'notification')).toEqual([]);
    host.send({ type: 'ready', panelToken: 'token-1' });
    await tick();
    expect(host.posted.filter((message) => message.type === 'notification')).toEqual([{
      type: 'notification',
      notificationType: 'warning',
      message: l('The effort of this chat was not restored: {0}.', reason),
    }]);
  });

  it('answers an opt-in this core cannot take in the chat\'s language', async () => {
    h = createHarness([folderEntry(A)]);
    const panelId = await h.manager.initializeHost(makeFakeHost());
    const refused = await h.manager.restoreSetup(panelId, { worktreeOptIn: { startRef: 'refs/heads/main', bringChanges: false } });
    expect(refused).toEqual([{ setting: 'worktreeOptIn', reason: l('Worktree chats are not available here') }]);
  });

  it('applies nothing to a chat that has a stored conversation by the time it runs', async () => {
    const efforts: string[] = [];
    h = createHarness([folderEntry(A)], { setPanelEffort: (_panelId, model, effort) => void efforts.push(`${effort} for ${model}`) });
    const panelId = await h.manager.initializeHost(makeFakeHost());
    h.sessions[0]!.storedId = 'stored-1';
    const setOptIn = vi.spyOn(h.manager.worktrees, 'setOptIn');
    const routedBefore = h.routed.length;

    expect(await h.manager.restoreSetup(panelId, { worktreeOptIn: { startRef: 'refs/heads/main', bringChanges: false }, model: 'openai/gpt-5', effort: 'low', thinkingDisabled: true })).toEqual([]);

    expect(setOptIn).not.toHaveBeenCalled();
    expect(h.routed.slice(routedBefore)).toEqual([]);
    expect(efforts).toEqual([]);
  });

  it('shows a refused worktree choice in the chat with its reason and the way to choose again, and still applies the rest', async () => {
    h = createHarness([folderEntry(A)]);
    const host = makeFakeHost();
    const panelId = await h.manager.initializeHost(host);
    const reason = l('The branch {0} no longer exists', 'refs/heads/gone');
    vi.spyOn(h.manager.worktrees, 'setOptIn').mockRejectedValue(new LocalizedError(reason));
    const routedBefore = h.routed.length;

    const refused = await h.manager.restoreSetup(panelId, { worktreeOptIn: { startRef: 'refs/heads/gone', bringChanges: false }, thinkingDisabled: true });

    expect(refused).toEqual([{ setting: 'worktreeOptIn', reason }]);
    expect(h.routed.slice(routedBefore).map(({ message }) => message)).toEqual([{ type: 'setPanelThinkingDisabled', disabled: true }]);
    // the notice waits for the page's ready, as a restored draft does
    host.send({ type: 'ready', panelToken: 'token-1' });
    await tick();
    expect(host.posted.filter((message) => message.type === 'notification')).toEqual([{
      type: 'notification',
      notificationType: 'warning',
      message: l('The worktree choice of this chat was not restored: {0}. To choose again, open New chat options and turn on Run in a new worktree.', reason),
    }]);
  });

  it('starts a restored chat in the mode and YOLO main hands it, whatever the folder\'s YOLO default', async () => {
    h = createHarness([folderEntry(A)], { settings: { user: { 'damocles.dangerouslySkipPermissions': true } } });
    const yoloByDefault = await h.manager.initializeHost(makeFakeHost());
    expect(h.instance(yoloByDefault).permissionHandler.getPermissions()).toEqual({ permissionMode: 'default', dangerouslySkipPermissions: true });

    const host = makeFakeHost();
    await h.manager.restorePanel(host, undefined, { permissionMode: 'plan', dangerouslySkipPermissions: false });
    const restored = [...h.manager.getPanels().values()].find((instance) => instance.host === host)!;
    expect(restored.permissionHandler.getPermissions()).toEqual({ permissionMode: 'plan', dangerouslySkipPermissions: false });

    h.dispose();
    h = createHarness([folderEntry(A)]);
    const yoloKept = makeFakeHost();
    await h.manager.restorePanel(yoloKept, undefined, { permissionMode: 'acceptEdits', dangerouslySkipPermissions: true });
    const kept = [...h.manager.getPanels().values()].find((instance) => instance.host === yoloKept)!;
    expect(kept.permissionHandler.getPermissions()).toEqual({ permissionMode: 'acceptEdits', dangerouslySkipPermissions: true });
  });

  // the YOLO a park or a relaunch kept goes through the host's policy, which may have changed since
  it('restores a chat on a host whose policy refuses YOLO with YOLO off, in the handed mode, and tells its page once ready', async () => {
    const remote = createFakeRemoteHost();
    remote.set('clientPolicy', 'client-a', { voice: true, allowBypass: false });
    h = createHarness([folderEntry(A)], { remote: remote.remote });
    const host = makeFakeHost();
    await h.manager.restorePanel(host, undefined, { permissionMode: 'plan', dangerouslySkipPermissions: true });
    const restored = [...h.manager.getPanels().values()].find((instance) => instance.host === host)!;
    expect(restored.permissionHandler.getPermissions()).toEqual({ permissionMode: 'plan', dangerouslySkipPermissions: false });
    expect(host.posted.filter((message) => message.type === 'permissionModeRefused')).toEqual([]);
    host.send({ type: 'ready', panelToken: 'token-1' });
    await tick();
    expect(host.posted.filter((message) => message.type === 'permissionModeRefused')).toEqual([{ type: 'permissionModeRefused', mode: 'dangerouslySkipPermissions', reason: 'remote-host' }]);
  });

  it('tells no refusal for a restored YOLO the host allows', async () => {
    const remote = createFakeRemoteHost();
    remote.set('clientPolicy', 'client-a', { voice: true, allowBypass: true });
    h = createHarness([folderEntry(A)], { remote: remote.remote });
    const host = makeFakeHost();
    await h.manager.restorePanel(host, undefined, { permissionMode: 'default', dangerouslySkipPermissions: true });
    host.send({ type: 'ready', panelToken: 'token-1' });
    await tick();
    expect([...h.manager.getPanels().values()].find((instance) => instance.host === host)!.permissionHandler.getPermissions()).toEqual({ permissionMode: 'default', dangerouslySkipPermissions: true });
    expect(host.posted.filter((message) => message.type === 'permissionModeRefused')).toEqual([]);
  });

  // New Chat's reuse gives what a fresh chat would, so a mode or YOLO the empty chat was given does not outlive it
  it('gives a renewed chat its folder\'s default mode and YOLO, and tells its page', async () => {
    const sent: string[] = [];
    h = createHarness([folderEntry(A)], { settings: { user: { 'damocles.permissionMode': 'acceptEdits' } }, sendCurrentSettings: async () => void sent.push('settings') });
    const panelId = await h.manager.initializeHost(makeFakeHost());
    const { permissionHandler } = h.instance(panelId);
    const session = h.sessions[0]!;
    session.takeNewChatModel.mockImplementation(async (_taken: string | undefined, claim: () => boolean) => claim());
    permissionHandler.setPermissionMode('plan');
    permissionHandler.setDangerouslySkipPermissions(true);
    sent.length = 0;

    expect(await h.manager.takeNewChatDefaults(panelId)).toBe(true);
    expect(permissionHandler.getPermissions()).toEqual({ permissionMode: 'acceptEdits', dangerouslySkipPermissions: false });
    expect(session.setPermissionMode).toHaveBeenCalledWith('acceptEdits');
    expect(sent).toEqual(['settings']);

    h.dispose();
    h = createHarness([folderEntry(A)], { settings: { user: { 'damocles.dangerouslySkipPermissions': true } } });
    const yoloByDefault = await h.manager.initializeHost(makeFakeHost());
    h.sessions[0]!.takeNewChatModel.mockImplementation(async (_taken: string | undefined, claim: () => boolean) => claim());
    h.instance(yoloByDefault).permissionHandler.setDangerouslySkipPermissions(false);
    expect(await h.manager.takeNewChatDefaults(yoloByDefault)).toBe(true);
    expect(h.instance(yoloByDefault).permissionHandler.getPermissions()).toEqual({ permissionMode: 'default', dangerouslySkipPermissions: true });
  });

  it('gives an empty new chat that chose nothing of its own the model a new chat starts on, holding the default it took from its claim on', async () => {
    const steps: string[] = [];
    let model: string | undefined = 'gpt-6-luna';
    h = createHarness([folderEntry(A)], {
      newChatModel: () => model,
      initPanelModel: (id, taken) => void steps.push(`init ${id} ${taken}`),
      cleanupPanelThinking: (id) => void steps.push(`cleanup ${id}`),
    });
    const panelId = await h.manager.initializeHost(makeFakeHost());
    const session = h.sessions[0]!;
    session.takeNewChatModel.mockImplementation(async (taken: string | undefined, claim: () => boolean) => {
      steps.push(`take ${taken}`);
      const claimed = claim();
      steps.push('publish');
      return claimed;
    });
    steps.length = 0;

    expect(await h.manager.takeNewChatDefaults(panelId)).toBe(true);
    expect(steps).toEqual(['take gpt-6-luna', `cleanup ${panelId}`, `init ${panelId} gpt-6-luna`, 'publish']);

    model = undefined;
    steps.length = 0;
    expect(await h.manager.takeNewChatDefaults(panelId)).toBe(true);
    expect(steps).toEqual(['take undefined', `cleanup ${panelId}`, `init ${panelId} `, 'publish']);
  });

  it('leaves a chat as it is when it has a conversation, a stored session, or a model, effort, thinking or worktree choice of its own', async () => {
    let settings: PanelSettingsSetup = {};
    const changes: string[] = [];
    h = createHarness([folderEntry(A)], {
      newChatModel: () => 'gpt-6-luna',
      panelSettings: () => settings,
      initPanelModel: (id) => void changes.push(`init ${id}`),
      cleanupPanelThinking: (id) => void changes.push(`cleanup ${id}`),
    });
    const panelId = await h.manager.initializeHost(makeFakeHost());
    const session = h.sessions[0]!;
    changes.length = 0;
    const optIn = vi.spyOn(h.manager.worktrees, 'optInOf').mockReturnValue(undefined);

    session.conversation = true;
    expect(await h.manager.takeNewChatDefaults(panelId)).toBe(false);
    session.conversation = false;
    session.storedId = 'stored-1';
    expect(await h.manager.takeNewChatDefaults(panelId)).toBe(false);
    session.storedId = null;
    for (const own of [{ model: 'claude-opus-5-5' }, { effort: 'low' }, { thinkingDisabled: true }] satisfies PanelSettingsSetup[]) {
      settings = own;
      expect(await h.manager.takeNewChatDefaults(panelId), JSON.stringify(own)).toBe(false);
    }
    settings = {};
    optIn.mockReturnValue({ startRef: 'refs/heads/main', bringChanges: false });
    expect(await h.manager.takeNewChatDefaults(panelId)).toBe(false);

    expect(session.takeNewChatModel).not.toHaveBeenCalled();
    expect(changes).toEqual([]);
  });

  it('changes nothing when the chat chose something of its own, or its session found a conversation, before the session claimed it', async () => {
    let settings: PanelSettingsSetup = {};
    const changes: string[] = [];
    h = createHarness([folderEntry(A)], {
      newChatModel: () => 'gpt-6-luna',
      panelSettings: () => settings,
      initPanelModel: (id) => void changes.push(`init ${id}`),
      cleanupPanelThinking: (id) => void changes.push(`cleanup ${id}`),
    });
    const panelId = await h.manager.initializeHost(makeFakeHost());
    const session = h.sessions[0]!;
    changes.length = 0;
    const optIn = vi.spyOn(h.manager.worktrees, 'optInOf').mockReturnValue(undefined);

    const own: Array<() => void> = [
      () => { settings = { model: 'claude-opus-5-5' }; },
      () => { settings = { effort: 'low' }; },
      () => { optIn.mockReturnValue({ startRef: 'refs/heads/main', bringChanges: false }); },
      () => { session.storedId = 'stored-1'; },
    ];
    for (const choose of own) {
      session.takeNewChatModel.mockImplementationOnce(async (_taken: string | undefined, claim: () => boolean) => {
        choose();
        return claim();
      });
      expect(await h.manager.takeNewChatDefaults(panelId)).toBe(false);
      settings = {};
      optIn.mockReturnValue(undefined);
      session.storedId = null;
    }
    session.takeNewChatModel.mockResolvedValueOnce(false);
    expect(await h.manager.takeNewChatDefaults(panelId)).toBe(false);

    expect(changes).toEqual([]);
  });

  it('answers false for a chat whose session was replaced or closed while it took the model, and claims nothing for a closed one', async () => {
    const changes: string[] = [];
    h = createHarness([folderEntry(A), folderEntry(B)], { newChatModel: () => 'gpt-6-luna', initPanelModel: (id) => void changes.push(`init ${id}`) });
    const host = makeFakeHost();
    const panelId = await h.manager.initializeHost(host, { initialFolderKey: folderKey(A) });
    changes.length = 0;

    h.sessions[0]!.takeNewChatModel.mockImplementationOnce(async (_taken: string | undefined, claim: () => boolean) => {
      const claimed = claim();
      await h.manager.switchPanelFolder(panelId, folderKey(B), 'user');
      return claimed;
    });
    expect(await h.manager.takeNewChatDefaults(panelId)).toBe(false);
    expect(h.sessions).toHaveLength(2);

    const replaced = h.sessions[1]!;
    changes.length = 0;
    replaced.takeNewChatModel.mockImplementationOnce(async (_taken: string | undefined, claim: () => boolean) => {
      host.closeFromUser();
      return claim();
    });
    expect(await h.manager.takeNewChatDefaults(panelId)).toBe(false);
    expect(changes).toEqual([]);
    await expect(h.manager.takeNewChatDefaults(panelId)).rejects.toThrow('The chat is not loaded');
  });

  it('tells its listeners when a message the setup names was handled, and not for a model pick, which the session tells once committed', async () => {
    const handled: string[] = [];
    h = createHarness([folderEntry(A)], { handleWebviewMessage: async (message) => void handled.push(message.type) });
    const host = makeFakeHost();
    const panelId = await h.manager.initializeHost(host);
    const changed: string[] = [];
    h.manager.onSetupChanged((id) => changed.push(id));
    host.send({ type: 'ready', panelToken: 'token-1' });
    host.send({ type: 'setPanelThinkingDisabled', disabled: true });
    host.send({ type: 'setPanelEffort', effort: 'high', model: 'm' });
    host.send({ type: 'setActiveModel', model: 'm' });
    host.send({ type: 'cancelSession' });
    await vi.waitFor(() => expect(handled).toContain('cancelSession'));
    // a round trip, so a change the last message would tell has landed
    await tick();
    expect(changed).toEqual([panelId, panelId]);
  });
});
