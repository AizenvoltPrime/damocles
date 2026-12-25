import { describe, expect, it, vi } from 'vitest';
import { MAX_OVERLAY_ITEMS, OVERLAY_CHANNELS } from '../../../preload/overlay-channels';
import { parseConnectTarget, registerConnectChannels, type ConnectActions } from '../connect-channels';

vi.mock('electron', () => ({}));

function setup(open: boolean | ((kind: string) => boolean) = true) {
  const handlers = new Map<string, (raw: unknown) => unknown>();
  const log = vi.fn();
  const actions: { [K in keyof ConnectActions]: ReturnType<typeof vi.fn> } = {
    checkName: vi.fn(() => ({ ok: true, name: 'n' })),
    rename: vi.fn(async () => ({ ok: true, name: 'n' })),
    parse: vi.fn(() => ({ ok: false, refused: '-F', reason: 'option' })),
    start: vi.fn(async () => ({ ok: true, attemptId: 'a', hostId: 'h' })),
    answer: vi.fn(),
    cancel: vi.fn(),
    browse: vi.fn(async () => ({ ok: false, error: 'notConnected' })),
    pickFolder: vi.fn(async () => ({ projectKey: 'k' })),
    runs: vi.fn(async () => []),
    killRun: vi.fn(async () => undefined),
    endTerminalHost: vi.fn(async () => true),
    openRun: vi.fn(async () => undefined),
    showLog: vi.fn(async () => undefined),
    setInstallFolder: vi.fn(async () => ({ ok: true })),
    copyHostKeyCommand: vi.fn(async () => undefined),
    updateAction: vi.fn(async () => undefined),
    allowBackground: vi.fn(async () => ({ result: 'enabled' as const })),
    entries: vi.fn(() => []),
    setSetting: vi.fn(async () => undefined),
    revokeCredentialHost: vi.fn(async () => undefined),
    revokeForgeAccount: vi.fn(async () => undefined),
    deliverHeldMemory: vi.fn(async () => ({ ok: true })),
    discardHeldMemory: vi.fn(async () => ({ ok: false, code: 'gone' })),
    setUpPasswordless: vi.fn(async () => ({ ok: true })),
    retryOldKey: vi.fn(async () => ({ ok: true })),
    openReplaceKeys: vi.fn(async () => undefined),
    startReplaceKeys: vi.fn(),
    stopReplaceKeys: vi.fn(),
    retryReplaceKey: vi.fn(async () => undefined),
    removalInfo: vi.fn(async () => ({ runs: [], offerRemoveKey: false, offerDisableLinger: false, otherDevices: [], sharedKeyHosts: [], sharedKeyHostCount: 0 })),
    conversionInfo: vi.fn(async () => ({ runs: [] })),
    convertToWsl2: vi.fn(async () => undefined),
    rebuildInfo: vi.fn(async () => ({ runs: [] })),
    rebuildContainer: vi.fn(async () => undefined),
    listContainers: vi.fn(async () => ({ ok: true as const, engine: 'docker' as const, containers: [] })),
    pickContainerFolder: vi.fn(async () => null),
    checkContainerFolder: vi.fn(async (_via: string, folder: string) => ({ ok: false as const, code: 'noDevcontainerConfig' as const, folder })),
    removeServer: vi.fn(async () => ({ ok: true, notices: [] })),
    retryRemoval: vi.fn(async () => ({ ok: true, notices: [] })),
    makePrivate: vi.fn(async () => ({ ok: true, exposed: [] })),
    cancelRepair: vi.fn(),
    operations: vi.fn(() => ({ hostId: 'h', revision: 1 })),
    forget: vi.fn(async () => undefined),
    openSettings: vi.fn(),
  };
  // handleWhileOpen as OverlayHost has it: closed answers a value, an open popup runs the handler
  registerConnectChannels({
    isOpen: (kind) => (typeof open === 'function' ? open(kind) : open),
    handleWhileOpen: (channel, isOpen, handler) => {
      handlers.set(channel, async (raw) => (isOpen() ? { ok: true, value: await handler(raw) } : { ok: false, reason: 'closed' }));
    },
  }, actions as unknown as ConnectActions, log);
  const call = (channel: string, raw: unknown): Promise<unknown> => Promise.resolve().then(() => handlers.get(channel)!(raw));
  return { actions, call, handlers, log };
}

describe('the Connect dialog channels', () => {
  it('registers every channel and answers closed while no connect request is open', async () => {
    const { handlers, call, actions } = setup(false);
    for (const channel of ['hostsCheckName', 'hostsRename', 'hostsParse', 'connectStart', 'connectAnswer', 'connectCancel', 'connectBrowse', 'connectPickFolder', 'hostsRuns', 'hostsKillRun', 'hostsEndTerminalHost', 'hostsOpenRun', 'hostsShowLog', 'hostsSetInstallFolder', 'hostsCopyHostKeyCommand', 'hostsUpdateAction'] as const) {
      expect(handlers.has(OVERLAY_CHANNELS[channel])).toBe(true);
    }
    expect(await call(OVERLAY_CHANNELS.connectCancel, { attemptId: 'a' })).toEqual({ ok: false, reason: 'closed' });
    expect(actions.cancel).not.toHaveBeenCalled();
  });

  it('passes exact, bounded payloads through and refuses anything else', async () => {
    const { call, actions } = setup();
    expect(await call(OVERLAY_CHANNELS.hostsCheckName, { name: 'prod', hostId: 'h1' })).toEqual({ ok: true, value: { ok: true, name: 'n' } });
    expect(actions.checkName).toHaveBeenCalledWith('prod', 'h1');
    await expect(call(OVERLAY_CHANNELS.hostsCheckName, { name: 'prod', extra: 1 })).rejects.toThrow('Malformed');
    await expect(call(OVERLAY_CHANNELS.hostsCheckName, { name: 'x'.repeat(10_000) })).rejects.toThrow('Malformed');
    await expect(call(OVERLAY_CHANNELS.hostsRename, { hostId: '', name: 'a' })).rejects.toThrow('Malformed');
    await expect(call(OVERLAY_CHANNELS.connectAnswer, { attemptId: 'a', promptId: 'p' })).rejects.toThrow('Malformed');
    await call(OVERLAY_CHANNELS.connectAnswer, { attemptId: 'a', promptId: 'p', answer: null });
    expect(actions.answer).toHaveBeenCalledWith('a', 'p', null, false);
    await call(OVERLAY_CHANNELS.connectAnswer, { attemptId: 'a', promptId: 'p', answer: 'pw', remember: true });
    expect(actions.answer).toHaveBeenCalledWith('a', 'p', 'pw', true);
    await expect(call(OVERLAY_CHANNELS.connectAnswer, { attemptId: 'a', promptId: 'p', answer: 'pw', remember: 'yes' })).rejects.toThrow('Malformed');
    await expect(call(OVERLAY_CHANNELS.connectBrowse, { hostId: 'h', path: 'a\0b' })).rejects.toThrow('Malformed');
    await call(OVERLAY_CHANNELS.connectBrowse, { hostId: 'h' });
    expect(actions.browse).toHaveBeenCalledWith('h', undefined);
    await expect(call(OVERLAY_CHANNELS.connectPickFolder, { hostId: 'h', path: '' })).rejects.toThrow('Malformed');
    await expect(call(OVERLAY_CHANNELS.hostsSetInstallFolder, { hostId: 'h' })).rejects.toThrow('Malformed');
    await call(OVERLAY_CHANNELS.hostsSetInstallFolder, { hostId: 'h', folder: null });
    expect(actions.setInstallFolder).toHaveBeenCalledWith('h', null);
    await expect(call(OVERLAY_CHANNELS.hostsKillRun, { hostId: 'h', runId: 7 })).rejects.toThrow('Malformed');
    await call(OVERLAY_CHANNELS.hostsOpenRun, { hostId: 'h', runId: 'term-1' });
    expect(actions.openRun).toHaveBeenCalledWith('h', 'term-1');
    expect(await call(OVERLAY_CHANNELS.hostsEndTerminalHost, { hostId: 'h' })).toEqual({ ok: true, value: true });
    expect(actions.endTerminalHost).toHaveBeenCalledWith('h');
    for (const bad of [{ hostId: '' }, { hostId: 'h', hostPid: 41 }, {}]) await expect(call(OVERLAY_CHANNELS.hostsEndTerminalHost, bad)).rejects.toThrow('Malformed');
    await expect(call(OVERLAY_CHANNELS.hostsOpenRun, { hostId: 'h', runId: 'term-1', projectKey: 'x' })).rejects.toThrow('Malformed');
    await expect(call(OVERLAY_CHANNELS.connectStart, { target: { hostId: 'h', input: 'x' } })).rejects.toThrow('Malformed');
  });

  it('opens the key replacement on a card\'s hosts and passes the batch\'s calls through, refusing anything else', async () => {
    const { actions, call, log } = setup();
    actions.openReplaceKeys.mockRejectedValueOnce(new Error('No window shows the key replacement'));
    await expect(call(OVERLAY_CHANNELS.hostsReplaceKeys, { hostId: 'h1' })).resolves.toEqual({ ok: true, value: undefined });
    expect(actions.openReplaceKeys).toHaveBeenCalledWith('h1');
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith('[remote] h1: the key replacement did not open: No window shows the key replacement'));
    await expect(call(OVERLAY_CHANNELS.hostsRetryOldKey, { hostId: 'h1' })).resolves.toEqual({ ok: true, value: { ok: true } });
    await call(OVERLAY_CHANNELS.replaceKeysStart, { batchId: 'b1' });
    await call(OVERLAY_CHANNELS.replaceKeysStop, { batchId: 'b1' });
    await call(OVERLAY_CHANNELS.replaceKeysRetry, { batchId: 'b1', hostId: 'h2' });
    expect([actions.startReplaceKeys.mock.calls, actions.stopReplaceKeys.mock.calls, actions.retryReplaceKey.mock.calls]).toEqual([[['b1']], [['b1']], [['h2', 'b1']]]);
    for (const [channel, raw] of [
      [OVERLAY_CHANNELS.hostsReplaceKeys, { hostIds: ['h1'] }],
      [OVERLAY_CHANNELS.hostsReplaceKeys, {}],
      [OVERLAY_CHANNELS.hostsReplaceKeys, { hostId: 7 }],
      [OVERLAY_CHANNELS.replaceKeysStart, { batchId: 'b1', extra: 1 }],
      [OVERLAY_CHANNELS.replaceKeysRetry, { batchId: 'b1' }],
    ] as const) await expect(call(channel, raw)).rejects.toThrow('Malformed');
    const closed = setup(false);
    await expect(closed.call(OVERLAY_CHANNELS.replaceKeysStart, { batchId: 'b1' })).resolves.toEqual({ ok: false, reason: 'closed' });
    // a batch row's prompt is cancelled from the key replacement alone
    const batchOnly = setup((kind) => kind === 'replaceKeys');
    await batchOnly.call(OVERLAY_CHANNELS.connectCancel, { attemptId: 'a2' });
    expect(batchOnly.actions.cancel).toHaveBeenCalledWith('a2');
  });

  it('passes a host update action of the closed list through and refuses anything else', async () => {
    const { call, actions } = setup();
    for (const action of ['switchWhenIdle', 'switchNow', 'checkForUpdates']) await call(OVERLAY_CHANNELS.hostsUpdateAction, { hostId: 'h', action });
    expect(actions.updateAction.mock.calls).toEqual([['h', 'switchWhenIdle'], ['h', 'switchNow'], ['h', 'checkForUpdates']]);
    for (const bad of [{ hostId: 'h', action: 'install' }, { hostId: 'h', action: 'switchNow', force: true }, { hostId: '', action: 'switchNow' }, { hostId: 'h' }, { action: 'switchNow' }]) {
      await expect(call(OVERLAY_CHANNELS.hostsUpdateAction, bad), JSON.stringify(bad)).rejects.toThrow('Malformed');
    }
    expect(actions.updateAction).toHaveBeenCalledTimes(3);
  });
});

describe('the Remote hosts channels', () => {
  it('rebuilds each setting change and refuses a key or value outside the contract', async () => {
    const { call, actions } = setup();
    await call(OVERLAY_CHANNELS.hostsSetSetting, { hostId: 'h', change: { key: 'color', value: 'danger' } });
    await call(OVERLAY_CHANNELS.hostsSetSetting, { hostId: 'h', change: { key: 'defaultPermissionMode', value: null } });
    await call(OVERLAY_CHANNELS.hostsSetSetting, { hostId: 'h', change: { key: 'allowBypass', value: true } });
    await call(OVERLAY_CHANNELS.hostsSetSetting, { hostId: 'h', change: { key: 'color', value: '#00808099' } });
    expect(actions.setSetting.mock.calls).toEqual([['h', { key: 'color', value: 'danger' }], ['h', { key: 'defaultPermissionMode', value: null }], ['h', { key: 'allowBypass', value: true }], ['h', { key: 'color', value: '#00808099' }]]);
    for (const change of [{ key: 'color', value: '#ff0000' }, { key: 'color', value: '#00ff00ff;background:url(x)' }, { key: 'color', value: '#00A0A0FF' }, { key: 'color', value: 'teal' }, { key: 'defaultPermissionMode', value: 'bypassPermissions' }, { key: 'allowBypass', value: 'yes' }, { key: 'installFolder', value: '/x' }, { key: 'color', value: 'danger', extra: 1 }]) {
      await expect(call(OVERLAY_CHANNELS.hostsSetSetting, { hostId: 'h', change })).rejects.toThrow('Malformed');
    }
    await expect(call(OVERLAY_CHANNELS.hostsRevokeCredential, { hostId: 'h', credentialHost: 'github.com/evil' })).rejects.toThrow('Malformed');
    await call(OVERLAY_CHANNELS.hostsRevokeCredential, { hostId: 'h', credentialHost: 'github.com' });
    expect(actions.revokeCredentialHost).toHaveBeenCalledWith('h', 'github.com');
    for (const account of [{ serverId: 'gitlab.com', accountId: 'github.com|1' }, { serverId: 'gitlab.com', accountId: 'gitlab.com|' }, 'gitlab.com|1']) {
      await expect(call(OVERLAY_CHANNELS.hostsRevokeForgeAccount, { hostId: 'h', account })).rejects.toThrow('Malformed');
    }
    await call(OVERLAY_CHANNELS.hostsRevokeForgeAccount, { hostId: 'h', account: { serverId: 'gitlab.com', accountId: 'gitlab.com|1' } });
    expect(actions.revokeForgeAccount).toHaveBeenCalledWith('h', 'gitlab.com|1');
    await expect(call(OVERLAY_CHANNELS.hostsRemoveServer, { hostId: 'h', options: { removeKey: true } })).rejects.toThrow('Malformed');
    await call(OVERLAY_CHANNELS.hostsRemoveServer, { hostId: 'h', options: { removeKey: true, disableLinger: false } });
    expect(actions.removeServer).toHaveBeenCalledWith('h', { removeKey: true, disableLinger: false });
    await expect(call(OVERLAY_CHANNELS.hostsRetryRemoval, { hostId: 'h', options: {} })).rejects.toThrow('Malformed');
    await call(OVERLAY_CHANNELS.hostsRetryRemoval, { hostId: 'h' });
    await expect(call(OVERLAY_CHANNELS.hostsConvertToWsl2, { hostId: 'h', force: true })).rejects.toThrow('Malformed');
    await call(OVERLAY_CHANNELS.hostsConversionInfo, { hostId: 'h' });
    await call(OVERLAY_CHANNELS.hostsConvertToWsl2, { hostId: 'h' });
    expect(actions.conversionInfo).toHaveBeenCalledWith('h');
    expect(actions.convertToWsl2).toHaveBeenCalledWith('h');
    expect(actions.retryRemoval).toHaveBeenCalledWith('h');
    const again = false;
    for (const raw of [{ hostId: 'h' }, { hostId: 'h', mode: 'read' }, { hostId: 'h', mode: 'read', again: 1 }, { hostId: 'h', mode: 'pending', again }, { hostId: 'h', mode: 'read', again, force: true }, { hostId: '', mode: 'read', again }]) {
      await expect(call(OVERLAY_CHANNELS.hostsMakePrivate, raw)).rejects.toThrow('Malformed');
    }
    await call(OVERLAY_CHANNELS.hostsMakePrivate, { hostId: 'h', mode: 'read', again: true });
    expect(actions.makePrivate).toHaveBeenCalledWith('h', 'read', true);
    for (const raw of [{}, { hostId: '' }, { hostId: 'h', mode: 'read' }, 'h']) await expect(call(OVERLAY_CHANNELS.hostsCancelRepair, raw)).rejects.toThrow('Malformed');
    await call(OVERLAY_CHANNELS.hostsCancelRepair, { hostId: 'h' });
    expect(actions.cancelRepair.mock.calls).toEqual([['h']]);
    await expect(call(OVERLAY_CHANNELS.hostsOperations, { hostId: 'h', revision: 1 })).rejects.toThrow('Malformed');
    await expect(call(OVERLAY_CHANNELS.hostsOperations, { hostId: '' })).rejects.toThrow('Malformed');
    expect(await call(OVERLAY_CHANNELS.hostsOperations, { hostId: 'h' })).toEqual({ ok: true, value: { hostId: 'h', revision: 1 } });
    expect(actions.operations).toHaveBeenCalledWith('h');
  });

  it('answers the saved hosts rebuilt field by field, as their pushes are, and rejects a list past the overlay bounds', async () => {
    const { call, actions } = setup();
    const entry = {
      hostId: 'h1',
      kind: 'ssh',
      authorityKey: 'ssh+h1',
      name: 'prod-1',
      destinationLabel: 'deploy@10.0.0.9',
      connection: 'connected',
      settings: { allowBypass: false, forwardAgent: true, rememberPassword: false, browserLocalNetwork: false, openLinksWithoutAsking: false },
      facts: { passwordless: true, keyInstalledByDamocles: false, lingerEnabledByDamocles: false, alwaysCredentialHosts: ['github.com'], alwaysForgeAccounts: [] },
      heldMemoryQueues: [{ queueId: 'client-old', count: 3, lastSeen: 1_700_000_000_000 }],
    };
    actions.entries.mockReturnValue([{ ...entry, password: 'not for the page', settings: { ...entry.settings, token: 'x' }, heldMemoryQueues: [{ ...entry.heldMemoryQueues[0], path: '/home/u/.damocles/outbox' }] }]);
    expect(await call(OVERLAY_CHANNELS.hostsList, {})).toEqual({ ok: true, value: [entry] });
    actions.entries.mockReturnValue([{ ...entry, heldMemoryQueues: [{ queueId: 'client-old', count: 0, lastSeen: 1 }] }]);
    await expect(call(OVERLAY_CHANNELS.hostsList, {})).rejects.toThrow('The saved hosts exceed the overlay bounds');
    actions.entries.mockReturnValue(Array.from({ length: MAX_OVERLAY_ITEMS + 1 }, (_, index) => ({ ...entry, hostId: `h${index}`, authorityKey: `ssh+h${index}` })));
    await expect(call(OVERLAY_CHANNELS.hostsList, {})).rejects.toThrow('The saved hosts exceed the overlay bounds');
    await expect(call(OVERLAY_CHANNELS.hostsList, { all: true })).rejects.toThrow('Malformed');
  });

  it('takes or discards a held memory queue by exact host and queue ids, and only while Settings or Connect shows', async () => {
    const { call, actions } = setup();
    expect(await call(OVERLAY_CHANNELS.hostsDeliverHeldMemory, { hostId: 'h', queueId: 'client-old' })).toEqual({ ok: true, value: { ok: true } });
    expect(actions.deliverHeldMemory).toHaveBeenCalledWith('h', 'client-old');
    expect(await call(OVERLAY_CHANNELS.hostsDiscardHeldMemory, { hostId: 'h', queueId: 'client-old' })).toEqual({ ok: true, value: { ok: false, code: 'gone' } });
    expect(actions.discardHeldMemory).toHaveBeenCalledWith('h', 'client-old');
    for (const raw of [{ hostId: 'h' }, { hostId: 'h', queueId: '' }, { hostId: 'h', queueId: 'q'.repeat(129) }, { hostId: 'h', queueId: 'q', all: true }]) {
      await expect(call(OVERLAY_CHANNELS.hostsDeliverHeldMemory, raw)).rejects.toThrow('Malformed');
      await expect(call(OVERLAY_CHANNELS.hostsDiscardHeldMemory, raw)).rejects.toThrow('Malformed');
    }
    const closed = setup(false);
    expect(await closed.call(OVERLAY_CHANNELS.hostsDeliverHeldMemory, { hostId: 'h', queueId: 'client-old' })).toEqual({ ok: false, reason: 'closed' });
    expect(closed.actions.deliverHeldMemory).not.toHaveBeenCalled();
  });
});

describe('parseConnectTarget', () => {
  it('rebuilds each target form and nothing else', () => {
    expect(parseConnectTarget({ target: { hostId: 'h1' } })).toEqual({ hostId: 'h1' });
    expect(parseConnectTarget({ target: { alias: 'prod-1', name: 'Prod' } })).toEqual({ alias: 'prod-1', name: 'Prod' });
    expect(parseConnectTarget({ target: { input: 'ssh deploy@10.0.0.9', name: '' } })).toEqual({ input: 'ssh deploy@10.0.0.9', name: '' });
    expect(parseConnectTarget({ target: { distro: 'Ubuntu-24.04', name: 'Ubuntu' } })).toEqual({ distro: 'Ubuntu-24.04', name: 'Ubuntu' });
    expect(parseConnectTarget({ target: { distro: '--shutdown', name: 'x' } })).toBeUndefined();
    expect(parseConnectTarget({ target: { distro: 'Ubuntu', name: 'x', input: 'y' } })).toBeUndefined();
    expect(parseConnectTarget({ target: { alias: '', name: 'x' } })).toBeUndefined();
    expect(parseConnectTarget({ target: { alias: 'a', name: 'x', options: [] } })).toBeUndefined();
    expect(parseConnectTarget({ target: 'h1' })).toBeUndefined();
    expect(parseConnectTarget({ target: { hostId: 'h1' }, more: true })).toBeUndefined();
  });
});
