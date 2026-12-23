import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Disposable } from '../../../platform/disposable';
import type { PanelHost } from '../../../platform/window-service';
import { createCoreEndpoint, createLoopback, createMainEndpoint, processActor, type ChatEntry, type ChatPermissions, type CoreInit, type MainEndpoint } from '../../core-protocol';
import { createActorContext, type ActorContext } from '../../core-protocol/actor';
import type { CorePlatform } from '../platform';
import { ARTIFACT_THEME_VARS } from '../../../shared/artifact-theme-vars';
import { MAX_CI_ATTACHMENT_CHARS, MAX_COMMIT_ATTACHMENT_CHARS, MAX_COMMIT_LABEL_CHARS, MAX_MCP_RESOURCE_LABEL_CHARS, MAX_TERMINAL_ATTACHMENT_CHARS, type ChatAttachmentInput } from '../../../shared/types/chat-attachment';
import { redactAttachment } from '../../../core/chat-panel/attachment-redaction';
import { resourceLabel } from '../../../core/chat-panel/mcp-resource-attachments';
import { redactText } from '../../../core/forge/tools/output';

const H = vi.hoisted(() => ({
  order: [] as string[],
  indexRemovals: 0,
  disposeProvider: (): Promise<void> => Promise.resolve(),
  disposeRuntime: (): Promise<void> => Promise.resolve(),
  panels: new Map<string, unknown>(),
  holdsPages: (_chat: unknown): boolean => false,
  activity: [] as Array<(panelId: string, activity: unknown) => void>,
  worktree: [] as Array<(event: unknown) => void>,
  permissions: [] as Array<(panelId: string) => void>,
  restored: [] as unknown[][],
  foreignDispatched: [] as unknown[][],
  foreignViews: [] as unknown[][],
  forgeCalls: [] as unknown[][],
  clientAuthListeners: [] as Array<() => void>,
  relayedMcpListeners: [] as Array<() => void>,
  // each relayed MCP request this core ran, with the signal it got
  relayedRuns: [] as Array<{ request: unknown; signal: AbortSignal | undefined }>,
  attached: [] as Array<{ panelId: string; view: { clientId?: string } }>,
  dispatched: [] as unknown[][],
  clientNetwork: [] as unknown[][],
  // each page open and restore: the authority whose context ran it, then its arguments
  pages: [] as unknown[][],
  // the folder of each file watch core started
  fileWatches: [] as string[],
  // the file: resolver each restore was given, under the authority whose context ran it
  servedTargets: [] as Array<[string, (url: string) => Promise<unknown>]>,
  // each release main asked of the remote chats' browser relay, and the browser setting the relay reads
  browserReleases: [] as unknown[][],
  browserEnabled: undefined as (() => boolean) | undefined,
  catalogRows: [] as unknown[],
  // by the folder looked from: the sessions with a file there
  sessionFiles: new Map<string, Set<string>>(),
  // settles when the panels' first ready was handled
  readied: Promise.resolve() as Promise<void>,
  // by core panel id: the setup PanelManager.setupOf answers
  setups: new Map<string, unknown>(),
  setupListeners: [] as Array<(panelId: string) => void>,
  restoredSetups: [] as unknown[][],
  held: new Map<string, { pending: unknown[]; refused: unknown[] }>(),
  attachmentListeners: [] as Array<(panelId: string) => void>,
  restoredAttachments: [] as unknown[][],
  added: [] as unknown[][],
  kept: [] as string[],
  clearedListeners: [] as Array<(panelId: string, replacedSessionId: string) => void>,
}));

vi.mock('../../../core/chat-panel/session-file-presence', () => ({
  sessionFileExistsFrom: async (cwd: string, sessionId: string) => H.sessionFiles.get(cwd)?.has(sessionId) === true,
}));

// a context's page calls, recorded under its authority
const browserOf = (authority: string) => ({
  openNewPageForChat: async (chat: unknown, url?: string) => void H.pages.push([authority, chat, url]),
  restoreChatPages: async (chat: unknown, urls: readonly string[], active?: number, servedTarget?: (url: string) => Promise<unknown>, ids?: readonly string[]) => {
    H.pages.push([authority, chat, urls, active, ...(ids !== undefined ? [ids] : [])]);
    if (servedTarget) H.servedTargets.push([authority, servedTarget]);
    // as a browser that did not start for the last page
    return urls.length > 1 ? [urls.length - 1] : [];
  },
  useClientCertificate: async (origin: string, filter: unknown, pageIdOf?: (host: PanelHost) => string | undefined) => void H.pages.push([authority, 'certificate', origin, filter, ...(pageIdOf ? [pageIdOf] : [])]),
});

vi.mock('../../../core/browser', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  BrowserServices: class {
    setClientNetwork = (authority: string, policy: unknown) => void H.clientNetwork.push([authority, policy]);
    forAuthority = browserOf;
    dispose = async () => undefined;
  },
}));

vi.mock('../browser-relay', () => ({
  createRemoteBrowsers: (deps: { readonly enabled: () => boolean }) => {
    H.browserEnabled = deps.enabled;
    return {
      tool: async () => ({ content: [] }),
      release: (authority: string, agentScope: unknown) => void H.browserReleases.push(['scope', authority, agentScope]),
      releaseAuthority: async (authority: string) => void H.browserReleases.push(['authority', authority]),
    };
  },
}));

vi.mock('../../../core/logger', () => ({ log: (line: string) => H.order.push(`log: ${line}`) }));
vi.mock('../../../core/chat-panel/session-ownership', async (importOriginal) => ({
  findStoredSessionHolder: (await importOriginal<typeof import('../../../core/chat-panel/session-ownership')>()).findStoredSessionHolder,
  announceLeaseRefusal: vi.fn(),
  leaseRefusalFor: vi.fn(),
}));
vi.mock('../../../core/pi-session/checkpoints', () => ({ runCheckpointMaintenance: async () => undefined, setCheckpointGitAvailability: () => undefined }));
vi.mock('../../../core/compass-index-removal', () => ({ removeCompassIndex: async () => void H.indexRemovals++ }));
vi.mock('../../../core/pi-session/mcp/mcp-auth', () => ({ setMcpSecretStorage: () => undefined }));
vi.mock('../../../core/voice/auto-disable', () => ({ setupAutoDisable: () => undefined }));
vi.mock('../../../core/workspace-folders/folder-registry', () => ({ settingsFolderOf: () => undefined }));
vi.mock('../../../core/pi-session/pi-runtime', () => ({
  PiRuntime: {
    exists: true,
    unlessRetired: () => ({
      userProviderIds: () => new Set(['lab']),
      userModelInfos: () => [{ value: 'lab/qwen3-32b', displayName: 'Qwen3 32B', description: '', origin: { kind: 'user', provider: 'lab', providerName: 'Lab' } }],
      modelInfoFor: (value: string) => (value === 'lab/qwen3-32b' ? { value, displayName: 'Qwen3 32B', description: '' } : undefined),
    }),
    onClientAuthChange: (listener: () => void) => {
      H.clientAuthListeners.push(listener);
      return () => undefined;
    },
    disposeInstance: () => {
      H.order.push('runtime.dispose');
      return H.disposeRuntime();
    },
  },
}));
vi.mock('../../../core/chat-panel', () => {
  const none = (): Disposable => ({ dispose: () => undefined });
  const target = { key: '/p', fsPath: '/p', name: 'p', label: 'p', projectScope: false };
  const panelManager = {
    getPanels: () => H.panels,
    whenReadied: async (panelId: string) => {
      H.order.push(`readied ${panelId}`);
      await H.readied;
    },
    heldPrompt: () => undefined,
    setupOf: (panelId: string) => H.setups.get(panelId),
    onSetupChanged: (listener: (panelId: string) => void) => {
      H.setupListeners.push(listener);
      return none();
    },
    draftAttachments: (panelId: string) => (H.panels.has(panelId) ? H.held.get(panelId) ?? { pending: [], refused: [] } : undefined),
    onAttachmentsChanged: (listener: (panelId: string) => void) => {
      H.attachmentListeners.push(listener);
      return none();
    },
    restoreAttachments: async (panelId: string, pending: unknown[], refused: unknown[], replace?: boolean) => void H.restoredAttachments.push([panelId, pending, refused, replace === true]),
    addTerminalAttachment: (panelId: string, attachment: unknown) => H.added.push([panelId, attachment]) > 0,
    keepUndelivered: (panelId: string) => {
      H.kept.push(panelId);
      return [{ type: 'text', text: 'queued' }];
    },
    restoreSetup: async (panelId: string, setup: unknown) => {
      H.restoredSetups.push([panelId, setup]);
      H.setups.set(panelId, setup);
      return [{ setting: 'worktreeOptIn', reason: { message: 'The branch {0} no longer exists', args: ['refs/heads/gone'] } }];
    },
    appendToComposer: async (panelId: string, text: string) => void H.order.push(`composer ${panelId} ${text}`),
    onActivity: (listener: (panelId: string, activity: unknown) => void) => {
      H.activity.push(listener);
      return none();
    },
    onDidChangeWorktreeState: (listener: (event: unknown) => void) => {
      H.worktree.push(listener);
      return none();
    },
    onTurnSettled: none,
    onChatChanges: none,
    onUsageThreshold: none,
    onAllPanelsClosed: none,
    onRestoreRetry: none,
    onConversationCleared: (listener: (panelId: string, replacedSessionId: string) => void) => {
      H.clearedListeners.push(listener);
      return none();
    },
    onPermissionsChanged: (listener: (panelId: string) => void) => {
      H.permissions.push(listener);
      return none();
    },
    broadcast: () => undefined,
    setWorktreeOptIn: async () => undefined,
    attachView: (panelId: string, view: { clientId?: string }) => {
      H.attached.push({ panelId, view });
      return none();
    },
    dispatchFromView: async (panelId: string, view: { clientId?: string }, message: { type: string }) => void H.dispatched.push([panelId, view.clientId, message.type]),
  };
  return {
    ChatPanelProvider: class {
      getPanelManager = () => panelManager;
      getFolderRegistry = () => ({ onDidChange: none, onDidChangeOwned: none, defaultTarget: () => target, targets: () => [target], ownedFolders: () => [], branchOf: () => undefined });
      getSessionCatalog = () => ({ onDidChange: none, list: async () => H.catalogRows, search: async () => H.catalogRows });
      getWebviewPrompts = () => ({});
      getVoiceService = () => ({});
      getBrowserService = () => ({ holdsPages: (chat: unknown) => H.holdsPages(chat), ...browserOf('local') });
      getMemoryService = () => ({});
      getProjectRelocations = () => ({ views: () => [], onDidChange: none });
      artifactChats = () => async () => new Map();
      onRelayedMcpChange = (listener: () => void) => {
        H.relayedMcpListeners.push(listener);
        return { dispose: () => undefined };
      };
      onClientModelsSourceChange = () => ({ dispose: () => undefined });
      clientModelsSource = async () => ({ definitions: [], builtinEntries: [], shown: {} });
      setHostModelVerdicts = () => undefined;
      setModelHosts = () => undefined;
      locatedUserModels = async () => [];
      runRelayedMcp = (request: unknown, signal?: AbortSignal) => {
        H.relayedRuns.push({ request, signal });
        return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('stopped'))));
      };
      restorePanel = async (...args: unknown[]) => void H.restored.push(args);
      dispatchForeign = async (...args: unknown[]) => void H.foreignDispatched.push(args);
      foreignViewAttached = (...args: unknown[]) => void H.foreignViews.push(['attached', ...args]);
      foreignViewDetached = (...args: unknown[]) => void H.foreignViews.push(['detached', ...args]);
      relayedForgeTool = async (params: unknown) => {
        H.forgeCalls.push(['tool', params]);
        return { text: 'framed' };
      };
      relayedForgeDescribe = async (params: unknown) => {
        H.forgeCalls.push(['describe', params]);
        return { ok: true, project: 'gitlab.com/grp/app', target: { serverId: 'gitlab.com', repoPath: 'grp/app', accountId: 'a' } };
      };
      dispose = () => {
        H.order.push('provider.dispose');
        return H.disposeProvider();
      };
    },
    flushCoreWrites: async () => void H.order.push('flushCoreWrites'),
  };
});

import { BundleTransfers } from '../../../core/bundles';
import { startCoreService } from '../core-service';
import { createFinishHolds } from '../worktrees';

const FOLDER = { key: '/p', fsPath: '/p', name: 'p', label: 'p', projectScope: false };
const IDLE = { state: 'idle', pendingKinds: [], pendingPrompts: [], background: false };

interface Chat {
  readonly host: PanelHost & { close: ReturnType<typeof vi.fn> };
  readonly instance: {
    host: PanelHost;
    folder: typeof FOLDER;
    restoreRetry?: string;
    session: { storedSessionId: string | null; currentSessionId?: string | null; sessionBinding?: string | null; hasConversation(): boolean; processing: boolean; browserRestoreTarget?(url: string): Promise<unknown> };
    permissionHandler: { permissions: ChatPermissions; getPermissions(): ChatPermissions };
  };
}

afterEach(() => {
  H.order.length = 0;
  H.panels.clear();
  H.activity.length = 0;
  H.worktree.length = 0;
  H.permissions.length = 0;
  H.setups.clear();
  H.setupListeners.length = 0;
  H.restoredSetups.length = 0;
  H.held.clear();
  H.attachmentListeners.length = 0;
  H.restoredAttachments.length = 0;
  H.added.length = 0;
  H.kept.length = 0;
  H.clearedListeners.length = 0;
  H.restored.length = 0;
  H.foreignDispatched.length = 0;
  H.foreignViews.length = 0;
  H.forgeCalls.length = 0;
  H.clientAuthListeners.length = 0;
  H.relayedMcpListeners.length = 0;
  H.relayedRuns.length = 0;
  H.attached.length = 0;
  H.dispatched.length = 0;
  H.clientNetwork.length = 0;
  H.pages.length = 0;
  H.fileWatches.length = 0;
  H.servedTargets.length = 0;
  H.browserReleases.length = 0;
  H.disposeProvider = () => Promise.resolve();
  H.disposeRuntime = () => Promise.resolve();
  H.holdsPages = () => false;
  H.readied = Promise.resolve();
});

// actors: the forwarding side's actor context, as a daemon stamps a client's requests; core then serves them as that client
// clientNetwork: the init's mirror of each remote authority's network policy; initRemote: a daemon's core's CoreInit.remote
function start(teardown: () => Promise<void> = async () => void H.order.push('teardown'), remote?: object, actors?: ActorContext, clientNetwork?: CoreInit['mirrors']['clientNetwork'], initRemote?: CoreInit['remote']): { main: MainEndpoint; addChat(panelId: string, viewId: string): Chat; foreign: Map<string, PanelHost>; authorities: Map<string, string> } {
  const loopback = createLoopback();
  const core = createCoreEndpoint(loopback.core, () => undefined, undefined, actors ? processActor : undefined);
  const main = createMainEndpoint(loopback.main, () => undefined, undefined, actors);
  const hosts = new Map<string, PanelHost>();
  const foreign = new Map<string, PanelHost>();
  const authorities = new Map<string, string>();
  const platform = {
    endpoint: core,
    panels: { get: (viewId: string) => hosts.get(viewId), attach: (viewId: string) => hosts.get(viewId), idOf: (host: PanelHost) => [...hosts].find(([, candidate]) => candidate === host)?.[0], foreign: (viewId: string) => foreign.get(viewId), foreignAuthority: (viewId: string) => authorities.get(viewId), attachForeign: (_authority: string, viewId: string) => {
      const proxy = {} as PanelHost;
      foreign.set(viewId, proxy);
      return proxy;
    }, detachForeign: (viewId: string) => void foreign.delete(viewId) },
    init: { git: { available: true }, e2eHooks: false, appInfo: { version: '3.7.0' }, mirrors: clientNetwork ? { clientNetwork } : {}, ...(initRemote ? { remote: initRemote } : {}) },
    secrets: {},
    settings: { get: <T>(_key: string, fallback: T) => fallback, onDidChange: () => ({ dispose: () => void H.order.push('subscription disposed') }) },
    setChatPrompts: () => undefined,
    fileWatchers: { watch: (folder: string) => (H.fileWatches.push(folder), { ready: Promise.resolve(), onDidCreate: () => ({ dispose: () => undefined }), onDidChange: () => ({ dispose: () => undefined }), onDidDelete: () => ({ dispose: () => undefined }), dispose: () => undefined }) },
    notifications: {},
    remote,
  } as unknown as CorePlatform;
  startCoreService(platform, {
    chatFolders: { set: () => undefined, changed: () => undefined },
    finishHolds: createFinishHolds(),
    teardown,
    flushLogs: async () => void H.order.push('flushLogs'),
    setPlatform: () => undefined,
    forgeRepositories: async () => ({ ok: false, text: 'no repository' }),
    onChatList: () => undefined,
  });
  return {
    main,
    foreign,
    authorities,
    addChat: (panelId, viewId) => {
      const host = { close: vi.fn(), onDispose: () => ({ dispose: () => undefined }) } as unknown as Chat['host'];
      hosts.set(viewId, host);
      const permissionHandler: Chat['instance']['permissionHandler'] = {
        permissions: { permissionMode: 'acceptEdits', dangerouslySkipPermissions: true },
        getPermissions: () => permissionHandler.permissions,
      };
      const instance: Chat['instance'] = { host, folder: FOLDER, session: { storedSessionId: 's-1', hasConversation: () => true, processing: false }, permissionHandler };
      H.panels.set(panelId, instance);
      return { host, instance };
    },
  };
}

describe('the chat list', () => {
  it("names each listed chat's recorded model as the model lists do, a user model's included", async () => {
    const { main } = start();
    const row = (provider: string, id: string) => ({ id: `${provider}-${id}`, timestamp: 0, preview: '', messageCount: 1, model: { provider, id } });
    H.catalogRows = [row('lab', 'qwen3-32b'), row('elsewhere', 'm')];
    const named = [{ ...row('lab', 'qwen3-32b'), model: { provider: 'lab', id: 'qwen3-32b', name: 'Qwen3 32B' } }, row('elsewhere', 'm')];
    expect(await main.request('catalog.list', { projectKey: '/p', complete: false })).toEqual(named);
    expect(await main.request('catalog.search', { projectKey: '/p', query: 'q' })).toEqual(named);
  });
});

describe('the start of a core, a daemon\'s included', () => {
  it('removes the old Compass index once, 20 seconds after it', async () => {
    H.indexRemovals = 0;
    vi.useFakeTimers();
    try {
      start();
      await vi.advanceTimersByTimeAsync(19_999);
      expect(H.indexRemovals).toBe(0);
      await vi.advanceTimersByTimeAsync(1 + 48 * 60 * 60 * 1000);
      expect(H.indexRemovals).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('removes nothing once the core shut down first', async () => {
    H.indexRemovals = 0;
    vi.useFakeTimers();
    try {
      const { main } = start();
      const shutdown = main.request('core.shutdown', {});
      await vi.advanceTimersByTimeAsync(19_999);
      await shutdown;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(H.indexRemovals).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('core.shutdown', () => {
  it('disposes the engine, then core\'s services, then lands core\'s config writes and its logs', async () => {
    const { main } = start();
    await main.request('core.shutdown', {});
    expect(H.order).toEqual(['runtime.dispose', 'provider.dispose', 'teardown', 'flushCoreWrites', 'log: Damocles core disposed', 'flushLogs']);
  });

  it('still lands core\'s writes and logs when the engine\'s dispose fails, and answers with that failure', async () => {
    H.disposeProvider = () => Promise.reject(new Error('memory close failed'));
    const { main } = start();
    await expect(main.request('core.shutdown', {})).rejects.toThrow('memory close failed');
    expect(H.order).toEqual(expect.arrayContaining(['teardown', 'flushCoreWrites', 'log: Damocles core disposed', 'flushLogs']));
    expect(H.order.indexOf('teardown')).toBeGreaterThan(H.order.indexOf('provider.dispose'));
    expect(H.order.some((step) => step.includes('memory close failed'))).toBe(true);
  });

  it('raises no unhandled rejection for a runtime dispose that fails while the provider still disposes', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      let providerDone!: () => void;
      H.disposeProvider = () => new Promise((resolve) => (providerDone = resolve));
      H.disposeRuntime = () => Promise.reject(new Error('runtime dispose failed'));
      const { main } = start();
      const shutdown = main.request('core.shutdown', {});
      await new Promise((resolve) => setImmediate(resolve));
      providerDone();
      await expect(shutdown).rejects.toThrow('runtime dispose failed');
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
      expect(H.order).toEqual(expect.arrayContaining(['teardown', 'flushCoreWrites', 'flushLogs']));
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('still lands core\'s writes and logs when the teardown fails', async () => {
    const { main } = start(() => Promise.reject(new Error('scm close failed')));
    await expect(main.request('core.shutdown', {})).rejects.toThrow('scm close failed');
    expect(H.order.slice(-4)).toEqual(['flushCoreWrites', expect.stringMatching(/^log: \[core\] shutdown step failed: Error: scm close failed/), 'log: Damocles core disposed', 'flushLogs']);
  });
});

describe('a request whose work changed a chat', () => {
  it('publishes the chat\'s entry before its reply', async () => {
    const { main, addChat } = start();
    addChat('panel-1', 'view-1');
    const order: string[] = [];
    main.onMirror('chats', ({ panelId, entry }) => order.push(`${panelId} ${entry?.viewId}`));
    await main.request('chats.setWorktreeOptIn', { panelId: 'panel-1', startRef: 'refs/heads/main', bringChanges: false });
    order.push('reply');
    expect(order).toEqual(['panel-1 view-1', 'reply']);
  });
});

describe('a chat\'s permissions', () => {
  const ASK_NO_YOLO: ChatPermissions = { permissionMode: 'default', dangerouslySkipPermissions: false };

  it('are on its entry, published again when they change, for main to hand the next core after this one ends', async () => {
    const { main, addChat } = start();
    const chat = addChat('panel-1', 'view-1');
    const entries: Array<ChatEntry | undefined> = [];
    main.onMirror('chats', ({ entry }) => entries.push(entry));
    await main.request('chats.setWorktreeOptIn', { panelId: 'panel-1', startRef: 'refs/heads/main', bringChanges: false });
    expect(entries.at(-1)?.permissions).toEqual({ permissionMode: 'acceptEdits', dangerouslySkipPermissions: true });

    chat.instance.permissionHandler.permissions = ASK_NO_YOLO;
    for (const listener of H.permissions) listener('panel-1');
    await main.request('chats.setWorktreeOptIn', { panelId: 'panel-1', startRef: 'refs/heads/main', bringChanges: false });
    expect(entries.map((entry) => entry?.permissions)).toEqual([{ permissionMode: 'acceptEdits', dangerouslySkipPermissions: true }, ASK_NO_YOLO]);
  });

  it('that main hands a restore reach the restored panel; a restore with none hands none', async () => {
    const { main, addChat } = start();
    const chat = addChat('panel-1', 'view-1');
    await main.request('chats.restore', { viewId: 'view-1', folderKey: '/p', permissions: ASK_NO_YOLO });
    await main.request('chats.restore', { viewId: 'view-1' });
    expect(H.restored).toEqual([[chat.host, '/p', ASK_NO_YOLO], [chat.host, undefined, undefined]]);
  });
});

describe('a new chat\'s setup', () => {
  const SETUP = { worktreeOptIn: { startRef: 'refs/heads/main', bringChanges: false }, model: 'openai/gpt-5', effort: 'low', thinkingDisabled: true } as const;

  it('is on its entry, published again when it changes, while the panel manager names one', async () => {
    const { main, addChat } = start();
    addChat('panel-1', 'view-1');
    const entries: Array<ChatEntry | undefined> = [];
    main.onMirror('chats', ({ entry }) => entries.push(entry));
    await main.request('chats.setWorktreeOptIn', { panelId: 'panel-1', startRef: 'refs/heads/main', bringChanges: false });
    expect(entries.at(-1)?.setup).toBeUndefined();

    H.setups.set('panel-1', SETUP);
    for (const listener of H.setupListeners) listener('panel-1');
    // a round trip, so the mirror publish has reached main
    await main.request('chats.whenReady', { panelId: 'none' });
    expect(entries.at(-1)?.setup).toEqual(SETUP);
  });

  it('is restored through the panel manager, whose refusals are the answer, with the entry published before the reply', async () => {
    const { main, addChat } = start();
    addChat('panel-1', 'view-1');
    const order: string[] = [];
    main.onMirror('chats', ({ entry }) => order.push(entry?.setup ? 'entry with setup' : 'entry'));
    const answer = await main.request('chats.restoreSetup', { panelId: 'panel-1', setup: SETUP });
    order.push('reply');
    expect(H.restoredSetups).toEqual([['panel-1', SETUP]]);
    expect(answer).toEqual({ refused: [{ setting: 'worktreeOptIn', reason: { message: 'The branch {0} no longer exists', args: ['refs/heads/gone'] } }] });
    expect(order).toEqual(['entry with setup', 'reply']);
  });
});

describe('a clear', () => {
  it('emits chat.cleared with the conversation it replaced, after the entry that names none', async () => {
    const { main, addChat } = start();
    const { instance } = addChat('panel-1', 'view-1');
    const order: unknown[] = [];
    main.onMirror('chats', ({ entry }) => order.push(entry?.sessionId ?? 'unstored'));
    main.onEvent('chat.cleared', (event) => order.push(event));
    instance.session.storedSessionId = null;
    for (const listener of H.clearedListeners) listener('panel-1', 's-1');
    await main.request('chats.whenReady', { panelId: 'none' });
    expect(order).toEqual(['unstored', { panelId: 'panel-1', replacedSessionId: 's-1' }]);
  });
});

describe('a chat\'s draft attachments', () => {
  const TERMINAL = { kind: 'terminal', source: 'selection', commandLine: null, exitCode: null, terminalTitle: 'pwsh', text: 'out', omittedLines: 0 } as const;
  const MCP = { kind: 'mcpResource', server: 'docs', uri: 'docs://a', name: 'a', serverId: 'mcp1/docs' } as const;

  it('publishes the chatAttachments topic after the chat\'s entry and again only when the set changed, never on the chats entry', async () => {
    const { main, addChat } = start();
    const topics: unknown[] = [];
    main.onMirror('chats', ({ entry }) => topics.push(entry ? 'entry' : 'gone'));
    main.onMirror('chatAttachments', (patch) => topics.push(patch));
    H.held.set('panel-1', { pending: [TERMINAL], refused: [] });
    addChat('panel-1', 'view-1');
    await main.request('chats.setWorktreeOptIn', { panelId: 'panel-1', startRef: 'refs/heads/main', bringChanges: false });
    for (const listener of H.attachmentListeners) listener('panel-1');
    H.held.set('panel-1', { pending: [], refused: [MCP] });
    for (const listener of H.attachmentListeners) listener('panel-1');
    for (const listener of H.attachmentListeners) listener('panel-1');
    await main.request('chats.whenReady', { panelId: 'none' });
    expect(topics).toEqual(['entry', { panelId: 'panel-1', pending: [TERMINAL] }, { panelId: 'panel-1', pending: [], refused: [MCP] }]);
  });

  it('publishes a maximal attachment of each kind as core holds it, which main\'s parser takes', async () => {
    const { main, addChat } = start();
    const topics: unknown[] = [];
    main.onMirror('chatAttachments', (patch) => topics.push(patch));
    // redaction lengthens it past the bound the capture cut it to
    const secretAtBound = `token=v ${'x'.repeat(MAX_COMMIT_LABEL_CHARS - 8)}`;
    expect(redactText(secretAtBound).length).toBeGreaterThan(MAX_COMMIT_LABEL_CHARS);
    const blank = ' '.repeat(MAX_MCP_RESOURCE_LABEL_CHARS + 1);
    const held = [
      { ...TERMINAL, exitCode: 2 ** 32 - 1, terminalTitle: secretAtBound, text: 'x'.repeat(MAX_TERMINAL_ATTACHMENT_CHARS) },
      { kind: 'commit', hash: 'a'.repeat(40), subject: secretAtBound, author: secretAtBound, authorDate: 0, text: 'x'.repeat(MAX_COMMIT_ATTACHMENT_CHARS), omittedLines: 0 },
      { ...MCP, name: resourceLabel('\u{1F600}'.repeat(MAX_MCP_RESOURCE_LABEL_CHARS), MCP.uri) },
      { ...MCP, uri: blank, name: resourceLabel(' \t ', blank) },
      { kind: 'artifact', artifactId: 'artifact-1', title: secretAtBound, version: 3 },
      { kind: 'ci', provider: 'gitlab', serverName: secretAtBound, pipelineNumber: 7, job: secretAtBound, state: 'failed', ref: secretAtBound, text: 'x'.repeat(MAX_CI_ATTACHMENT_CHARS), omittedLines: 0 },
    ].map((attachment) => redactAttachment(attachment as ChatAttachmentInput));
    H.held.set('panel-1', { pending: held, refused: [] });
    addChat('panel-1', 'view-1');
    await main.request('chats.setWorktreeOptIn', { panelId: 'panel-1', startRef: 'refs/heads/main', bringChanges: false });
    for (const listener of H.attachmentListeners) listener('panel-1');
    await main.request('chats.whenReady', { panelId: 'none' });
    expect(topics).toEqual([{ panelId: 'panel-1', pending: held }]);
  });

  it('refuses an added attachment its own mirror parser would refuse, before the panel manager sees it', async () => {
    const { main, addChat } = start();
    addChat('panel-1', 'view-1');
    await expect(main.request('chats.addAttachment', { panelId: 'panel-1', attachment: { ...TERMINAL, exitCode: 2 ** 32 } })).rejects.toThrow();
    expect(await main.request('chats.addAttachment', { panelId: 'panel-1', attachment: TERMINAL })).toBe(true);
    expect(H.added).toEqual([['panel-1', TERMINAL]]);
  });

  it('names a new chat\'s unwritten session on its entry, which its page names in its posts, and none once it is written', async () => {
    const { main, addChat } = start();
    const { instance } = addChat('panel-1', 'view-1');
    instance.session.storedSessionId = null;
    instance.session.currentSessionId = 'live-1';
    const entries: Array<ChatEntry | undefined> = [];
    main.onMirror('chats', ({ entry }) => entries.push(entry));
    for (const listener of H.setupListeners) listener('panel-1');
    await main.request('chats.whenReady', { panelId: 'none' });
    expect(entries.at(-1)?.liveSessionId).toBe('live-1');
    instance.session.storedSessionId = 'live-1';
    for (const listener of H.setupListeners) listener('panel-1');
    await main.request('chats.whenReady', { panelId: 'none' });
    expect(entries.at(-1)).toMatchObject({ sessionId: 'live-1' });
    expect(entries.at(-1)?.liveSessionId).toBeUndefined();
  });

  it('names why the chat\'s session bound, a start, a resume or a clear, on its entry', async () => {
    const { main, addChat } = start();
    const { instance } = addChat('panel-1', 'view-1');
    const entries: Array<ChatEntry | undefined> = [];
    main.onMirror('chats', ({ entry }) => entries.push(entry));
    for (const binding of ['start', 'resume', 'clear', null]) {
      instance.session.sessionBinding = binding;
      for (const listener of H.setupListeners) listener('panel-1');
      await main.request('chats.whenReady', { panelId: 'none' });
    }
    expect(entries.map((entry) => entry?.sessionBinding)).toEqual(['start', 'resume', 'clear', undefined]);
  });

  it('re-adds a restored draft\'s attachments through the panel manager, the refused ones after', async () => {
    const { main, addChat } = start();
    addChat('panel-1', 'view-1');
    await main.request('chats.restoreAttachments', { panelId: 'panel-1', pending: [TERMINAL], refused: [MCP] });
    await main.request('chats.restoreAttachments', { panelId: 'panel-1', pending: [], replace: true });
    expect(H.restoredAttachments).toEqual([['panel-1', [TERMINAL], [MCP], false], ['panel-1', [], [], true]]);
    await expect(main.request('chats.restoreAttachments', { panelId: 'gone', pending: [] })).rejects.toThrow();
  });

  it('answers chats.keepUndelivered with the chat\'s queue', async () => {
    const { main, addChat } = start();
    addChat('panel-1', 'view-1');
    expect(await main.request('chats.keepUndelivered', { panelId: 'panel-1' })).toEqual([{ type: 'text', text: 'queued' }]);
    expect(H.kept).toEqual(['panel-1']);
  });
});

describe('settingsView.attach', () => {
  it('names the device whose overlay attached, so only that device\'s posts and replies reach it', async () => {
    const actors = createActorContext();
    const { main } = start(undefined, undefined, actors);
    await actors.run('laptop', () => main.request('settingsView.attach', { panelId: 'panel-1', attachment: 1, scope: 'user' }));
    await main.request('settingsView.attach', { panelId: 'panel-2', attachment: 2 });
    expect(H.attached.map(({ panelId, view }) => [panelId, view.clientId])).toEqual([['panel-1', 'laptop'], ['panel-2', undefined]]);
  });

  it('runs each device\'s request on one chat as the view that device attached', async () => {
    const actors = createActorContext();
    const { main } = start(undefined, undefined, actors);
    await actors.run('laptop', () => main.request('settingsView.attach', { panelId: 'panel-1', attachment: 1 }));
    await actors.run('desktop', () => main.request('settingsView.attach', { panelId: 'panel-1', attachment: 2 }));
    await actors.run('desktop', () => main.request('settingsView.dispatch', { attachment: 2, message: { type: 'requestSettingsState' } }));
    await actors.run('laptop', () => main.request('settingsView.dispatch', { attachment: 1, message: { type: 'requestSettingsState' } }));
    expect(H.dispatched).toEqual([['panel-1', 'desktop', 'requestSettingsState'], ['panel-1', 'laptop', 'requestSettingsState']]);
  });
});

describe('chats.unload', () => {
  it('closes an idle chat', async () => {
    const { main, addChat } = start();
    const chat = addChat('panel-1', 'view-1');
    expect(await main.request('chats.unload', { viewId: 'view-1', empty: false })).toBe(true);
    expect(chat.host.close).toHaveBeenCalledOnce();
  });

  it('refuses a chat that became active, holds its worktree setup, restores, or holds pages', async () => {
    const { main, addChat } = start();
    const chat = addChat('panel-1', 'view-1');
    const unload = (): Promise<boolean> => main.request('chats.unload', { viewId: 'view-1', empty: false });

    for (const listener of H.activity) listener('panel-1', { ...IDLE, state: 'running' });
    expect(await unload()).toBe(false);
    for (const listener of H.activity) listener('panel-1', IDLE);

    const event = { panelId: 'panel-1', projectPath: '/p', workingFolder: '/p', busy: false, state: { phase: 'creating', place: 'worktree', canHandOff: false } };
    for (const listener of H.worktree) listener(event);
    expect(await unload()).toBe(false);
    for (const listener of H.worktree) listener({ ...event, state: { ...event.state, phase: 'ready' } });

    chat.instance.restoreRetry = 's-1';
    expect(await unload()).toBe(false);
    delete chat.instance.restoreRetry;

    H.holdsPages = (host) => host === chat.host;
    expect(await unload()).toBe(false);
    H.holdsPages = () => false;

    expect(await unload()).toBe(true);
    expect(chat.host.close).toHaveBeenCalledOnce();
  });

  it('refuses an empty chat that has a conversation or a session file by now', async () => {
    const { main, addChat } = start();
    const chat = addChat('panel-1', 'view-1');
    expect(await main.request('chats.unload', { viewId: 'view-1', empty: true })).toBe(false);
    chat.instance.session = { storedSessionId: null, hasConversation: () => false, processing: false };
    expect(await main.request('chats.unload', { viewId: 'view-1', empty: true })).toBe(true);
  });
});

describe('chats.sessionFileExists', () => {
  it('looks for the session\'s file from the folder the view\'s chat works in, and refuses a view with no chat', async () => {
    const { main, addChat } = start();
    addChat('panel-1', 'view-1');
    H.sessionFiles.set('/p', new Set(['s-stored']));
    expect(await main.request('chats.sessionFileExists', { viewId: 'view-1', sessionId: 's-stored' })).toBe(true);
    expect(await main.request('chats.sessionFileExists', { viewId: 'view-1', sessionId: 's-empty' })).toBe(false);
    await expect(main.request('chats.sessionFileExists', { viewId: 'view-2', sessionId: 's-stored' })).rejects.toThrow('not loaded');
  });
});

describe('chats.leaseRefusal', () => {
  // A chat whose resume switch is still in flight holds the target before main's mirror names it, and a second panel's
  // claim would be refused, leaving that panel empty.
  it('shows an open the chat that holds the conversation, and leaves any other ask to the lease', async () => {
    const { main, addChat } = start();
    const chat = addChat('panel-1', 'view-1');
    const reveal = vi.fn();
    Object.assign(chat.host, { reveal });
    Object.assign(chat.instance.session, { holdsSession: (sessionId: string) => sessionId === 's-1' || sessionId === 's-2' });

    expect(await main.request('chats.leaseRefusal', { sessionId: 's-2', announce: true })).toBe(true);
    expect(reveal).toHaveBeenCalledOnce();
    expect(await main.request('chats.leaseRefusal', { sessionId: 's-2', announce: false })).toBe(false);
    expect(await main.request('chats.leaseRefusal', { sessionId: 's-3', announce: true })).toBe(false);
    expect(reveal).toHaveBeenCalledOnce();
  });

  it('never reveals the holder on a remote core, whose other device joins the conversation instead (views.join)', async () => {
    const { main, addChat } = start(undefined, undefined, undefined, undefined, { hostId: 'h' });
    const chat = addChat('panel-1', 'view-1');
    const reveal = vi.fn();
    Object.assign(chat.host, { reveal });
    Object.assign(chat.instance.session, { holdsSession: () => true });
    expect(await main.request('chats.leaseRefusal', { sessionId: 's-1', announce: true })).toBe(false);
    expect(reveal).not.toHaveBeenCalled();
  });
});

describe('panels.foreignMessage', () => {
  it('dispatches a FOREIGN_VIEW_MESSAGES message of an attached remote view, and refuses any other message or an unattached view', async () => {
    const { main, foreign } = start();
    const proxy = {} as PanelHost;
    foreign.set('remote-view', proxy);
    await main.request('panels.foreignMessage', { viewId: 'remote-view', message: { type: 'startVoiceRecording' } });
    await main.request('panels.foreignMessage', { viewId: 'remote-view', message: { type: 'setPinnedHeaderHidden', hidden: true } });
    await main.request('panels.foreignMessage', { viewId: 'remote-view', message: { type: 'requestSubscriptionUsage' } });
    for (const message of [{ type: 'sendMessage', text: 'hi' }, { type: 'setPermissionMode', mode: 'default' }, { type: 'requestMemories' }]) {
      await expect(main.request('panels.foreignMessage', { viewId: 'remote-view', message })).rejects.toThrow('Only voice, user-setting and user-scope messages reach this computer from a remote chat');
    }
    await expect(main.request('panels.foreignMessage', { viewId: 'other-view', message: { type: 'startVoiceRecording' } })).rejects.toThrow('The remote chat view is not attached');
    expect(H.foreignDispatched).toEqual([[proxy, { type: 'startVoiceRecording' }, 'remote-view'], [proxy, { type: 'setPinnedHeaderHidden', hidden: true }, 'remote-view'], [proxy, { type: 'requestSubscriptionUsage' }, 'remote-view']]);
  });
});

describe('user.forge', () => {
  it("serves a remote chat's GitHub and GitLab calls with this computer's provider, and tells it of each remote view's proxy", async () => {
    const { main } = start();
    const request = { tool: 'ForgePipelines', input: {}, authorityKey: 'ssh+prod-1', projectKey: 'ssh+prod-1|/srv/app', project: 'app', endpoints: [] };
    await expect(main.request('user.forge.tool', { request, viewId: 'remote-view', toolCallId: 'call-1' })).resolves.toEqual({ text: 'framed' });
    await expect(main.request('user.forge.describe', { request, toolCallId: 'call-1', approval: false })).resolves.toEqual({ ok: true, project: 'gitlab.com/grp/app', target: { serverId: 'gitlab.com', repoPath: 'grp/app', accountId: 'a' } });
    expect(H.forgeCalls).toEqual([['tool', { request, viewId: 'remote-view', toolCallId: 'call-1' }], ['describe', { request, toolCallId: 'call-1', approval: false }]]);
    await main.request('panels.attachForeign', { authority: 'ssh+prod-1', viewId: 'remote-view' });
    await main.request('panels.detachForeign', { viewId: 'remote-view' });
    expect(H.foreignViews.map((entry) => entry.slice(0, 2))).toEqual([['attached', 'remote-view'], ['detached', 'remote-view']]);
  });
});

describe('user.mcpChanged', () => {
  it('reports a change of this computer\'s relayed MCP servers, and a daemon\'s core sends none', async () => {
    const { main } = start();
    const heard = vi.fn();
    main.onEvent('user.mcpChanged', heard);
    for (const listener of H.relayedMcpListeners) listener();
    await vi.waitFor(() => expect(heard).toHaveBeenCalledTimes(1));
    H.relayedMcpListeners.length = 0;
    start(undefined, { hostId: 'h', clients: { onDidChange: () => ({ dispose: () => undefined }) } });
    expect(H.relayedMcpListeners).toEqual([]);
  });
});

describe('a remote chat\'s relayed MCP request on this computer\'s core', () => {
  it('ends the call, the resource listing and the read when the remote caller stops', async () => {
    const { main } = start();
    const requests = [
      () => ['user.mcp.call', { server: 'notes', tool: 'search', args: {} }] as const,
      () => ['user.mcp.resources', { server: 'notes', kind: 'resources' }] as const,
      () => ['user.mcp.readResource', { server: 'notes', uri: 'notes://a' }] as const,
    ];
    for (const [index, request] of requests.entries()) {
      const stop = new AbortController();
      const [method, params] = request();
      const pending = (main.request as (name: string, value: unknown, signal: AbortSignal) => Promise<unknown>)(method, params, stop.signal);
      pending.catch(() => undefined);
      await vi.waitFor(() => expect(H.relayedRuns).toHaveLength(index + 1));
      expect(H.relayedRuns[index]!.signal?.aborted).toBe(false);
      stop.abort();
      await vi.waitFor(() => expect(H.relayedRuns[index]!.signal?.aborted).toBe(true));
    }
  });
});

describe('this computer\'s own model requests', () => {
  it('are served by this computer\'s core and by no daemon\'s core', async () => {
    const calls = [
      ['user.models.source', {}],
      ['user.models.hostVerdicts', { hostId: 'h1' }],
      ['user.models.hosts', { hosts: [] }],
      ['user.models.located', {}],
    ] as const;
    const local = start().main;
    for (const [method, params] of calls) await expect((local.request as (name: string, value: unknown) => Promise<unknown>)(method, params)).resolves.not.toThrow();
    const daemons = start(undefined, { hostId: 'h', clients: { onDidChange: () => ({ dispose: () => undefined }) } }).main;
    for (const [method, params] of calls) await expect((daemons.request as (name: string, value: unknown) => Promise<unknown>)(method, params), method).rejects.toThrow();
  });
});

describe('user.clientAuthChanged', () => {
  it('reports this computer\'s sign-in changes, and a daemon\'s core sends none', async () => {
    const { main } = start();
    const heard = vi.fn();
    main.onEvent('user.clientAuthChanged', heard);
    for (const listener of H.clientAuthListeners) listener();
    await vi.waitFor(() => expect(heard).toHaveBeenCalledTimes(1));
    H.clientAuthListeners.length = 0;
    start(undefined, { hostId: 'h', clients: { onDidChange: () => ({ dispose: () => undefined }) } });
    expect(H.clientAuthListeners).toEqual([]);
  });
});

describe('a remote authority\'s browser network policy', () => {
  it('reaches its context from the init, then from every clientNetwork delta main publishes', () => {
    const { main } = start(undefined, undefined, undefined, { 'ssh-a': { allowedPorts: [3000], allowLocalNetwork: false } });
    main.publish('clientNetwork', { authority: 'ssh-b', allowedPorts: [8080], allowLocalNetwork: true });
    main.publish('clientNetwork', { authority: 'ssh-a', allowedPorts: [], allowLocalNetwork: false });
    expect(H.clientNetwork).toEqual([
      ['ssh-a', { allowedPorts: [3000], allowLocalNetwork: false }],
      ['ssh-b', { allowedPorts: [8080], allowLocalNetwork: true }],
      ['ssh-a', { allowedPorts: [], allowLocalNetwork: false }],
    ]);
  });
});

describe('a remote chat\'s browser on this core', () => {
  it('releases an agent\'s scope and Forget host\'s authority through the relay, which reads this computer\'s browser setting', async () => {
    const { main } = start();
    await main.request('user.browser.release', { authority: 'ssh-a', agentScope: { viewId: 'view-1', scope: 'agent-1', closeTabs: true, discard: true } });
    await main.request('user.browser.release', { authority: 'ssh-a' });
    expect(H.browserReleases).toEqual([
      ['scope', 'ssh-a', { viewId: 'view-1', scope: 'agent-1', closeTabs: true, discard: true }],
      ['authority', 'ssh-a'],
    ]);
    // the test platform's settings answer every default, and the browser is on by default
    expect(H.browserEnabled?.()).toBe(true);
  });
});

describe('a chat\'s browser pages', () => {
  it('open and restore in this core\'s context for its own chat, and in the authority\'s context for a remote chat it shows', async () => {
    const { main, addChat, foreign, authorities } = start();
    const chat = addChat('panel-1', 'view-1');
    const proxy = {} as PanelHost;
    foreign.set('remote-view', proxy);
    authorities.set('remote-view', 'ssh-h1');
    await main.request('browser.newPage', { chatViewId: 'view-1', url: 'https://example.com/' });
    await main.request('browser.newPage', { chatViewId: 'remote-view', url: 'http://localhost:3000/' });
    await main.request('chats.restorePages', { viewId: 'view-1', urls: ['https://a.test/'] });
    await main.request('chats.restorePages', { viewId: 'remote-view', urls: ['http://localhost:3000/', 'http://localhost:4000/'], activePage: 1 });
    await main.request('chats.restorePages', { viewId: 'view-1', urls: ['https://b.test/', 'https://c.test/'], ids: ['id-b', 'id-c'] });
    expect(H.pages).toEqual([
      ['local', chat.host, 'https://example.com/'],
      ['ssh-h1', proxy, 'http://localhost:3000/'],
      ['local', chat.host, ['https://a.test/'], undefined],
      ['ssh-h1', proxy, ['http://localhost:3000/', 'http://localhost:4000/'], 1],
      ['local', chat.host, ['https://b.test/', 'https://c.test/'], undefined, ['id-b', 'id-c']],
    ]);
  });

  it('answer main the pages a reopen could not try, and none for a view core does not hold', async () => {
    const { main, addChat } = start();
    const chat = addChat('panel-1', 'view-1');
    expect(await main.request('chats.reopenPages', { viewId: 'view-1', urls: ['https://b.test/', 'https://c.test/'], activePage: 0, ids: ['id-b', 'id-c'] })).toEqual({ deferred: [1] });
    expect(await main.request('chats.reopenPages', { viewId: 'gone', urls: ['https://a.test/'] })).toEqual({ deferred: [] });
    expect(H.pages).toEqual([['local', chat.host, ['https://b.test/', 'https://c.test/'], 0, ['id-b', 'id-c']]]);
  });

  it('reopen a saved file: page of their own chat through its session once its first ready was handled, and give a remote chat\'s none', async () => {
    const { main, addChat, foreign, authorities } = start();
    const chat = addChat('panel-1', 'view-1');
    chat.instance.session.browserRestoreTarget = async (url) => {
      H.order.push(`target ${url}`);
      return { url: 'http://127.0.0.1:5000/__damocles_preview/open?t=x&p=a.html' };
    };
    foreign.set('remote-view', {} as PanelHost);
    authorities.set('remote-view', 'ssh-h1');
    await main.request('chats.restorePages', { viewId: 'view-1', urls: ['file:///p/a.html'] });
    await main.request('chats.restorePages', { viewId: 'remote-view', urls: ['file:///p/a.html'] });
    expect(H.servedTargets.map(([authority]) => authority)).toEqual(['local']);
    const [[, target]] = H.servedTargets as [[string, (url: string) => Promise<unknown>]];
    expect(await target('file:///p/a.html')).toEqual({ url: 'http://127.0.0.1:5000/__damocles_preview/open?t=x&p=a.html' });
    expect(H.order.filter((line) => !line.startsWith('log: '))).toEqual(['readied panel-1', 'target file:///p/a.html']);
    H.panels.clear();
    expect(await target('file:///p/a.html')).toEqual({ refused: 'its chat is not loaded' });
  });

  it('take a client certificate rule into local chats\' context only, as main sent it', async () => {
    const { main } = start();
    const filter = { ISSUER: { CN: 'Corp CA' }, SUBJECT: { CN: 'alice', OU: 'Sales' } };
    await main.request('browser.useClientCertificate', { origin: 'https://intranet.test:443', filter });
    expect(H.pages).toEqual([['local', 'certificate', 'https://intranet.test:443', filter]]);
  });

  it('hand the browser restart main\'s id of each page view, which the page reopened for it carries back', async () => {
    const { main, addChat } = start();
    const filter = { ISSUER: { CN: 'Corp CA' }, SUBJECT: { CN: 'alice' } };
    const page = addChat('panel-1', 'page-view').host;
    await main.request('browser.useClientCertificate', { origin: 'https://intranet.test:443', filter, pageIds: { 'page-view': 'id-1' } });
    const [[, , , , pageIdOf]] = H.pages as [[string, string, string, unknown, (host: PanelHost) => string | undefined]];
    expect(pageIdOf(page)).toBe('id-1');
    expect(pageIdOf({} as PanelHost)).toBeUndefined();
  });

  it('open nowhere for a view core neither holds nor holds a remote proxy with an authority for', async () => {
    const { main, foreign } = start();
    foreign.set('no-authority', {} as PanelHost);
    for (const chatViewId of ['gone', 'no-authority']) {
      await expect(main.request('browser.newPage', { chatViewId })).rejects.toThrow('The chat is not loaded');
      await main.request('chats.restorePages', { viewId: chatViewId, urls: ['https://a.test/'] });
    }
    expect(H.pages).toEqual([]);
  });
});

describe("a restored chat's artifacts", () => {
  // A restored chat claims its stored session when its webview's first ready is handled (ready.savedSessionId), after chats.restore.
  it('are asked of its session only once its first ready was handled, for read, info, thumbnailPut, watch and saved state', async () => {
    const { main, addChat } = start();
    const chat = addChat('panel-1', 'view-1');
    const asked: string[] = [];
    (chat.instance.session as unknown as { artifacts: unknown }).artifacts = {
      read: async () => { asked.push('read'); return { bytes: new Uint8Array([1]) }; },
      info: async () => { asked.push('info'); return { title: 'T', path: '/a/index.html' }; },
      putThumbnail: async () => void asked.push('thumbnailPut'),
      mayOpen: async () => { asked.push('mayOpen'); return true; },
      stateGet: async (_artifactId: string, key: string) => { asked.push(`stateGet ${key}`); return { json: 'true' }; },
      stateSet: async (_artifactId: string, key: string, json: string) => { asked.push(`stateSet ${key} ${json}`); return 'quotaExceeded'; },
      stateRemove: async (_artifactId: string, key: string) => { asked.push(`stateRemove ${key}`); return { bytes: 0 }; },
      stateKeys: async () => { asked.push('stateKeys'); return { keys: ['done'], bytes: 8 }; },
      stateClear: async () => { asked.push('stateClear'); return { bytes: 0 }; },
    };
    let ready!: () => void;
    H.readied = new Promise<void>((resolve) => { ready = resolve; });
    const id = '0190a0b1-0000-7000-8000-000000000501.chart';
    const answers = Promise.all([
      main.request('artifacts.read', { panelId: 'panel-1', artifactId: id, relPath: 'index.html' }),
      main.request('artifacts.info', { panelId: 'panel-1', artifactId: id }),
      main.request('artifacts.thumbnailPut', { panelId: 'panel-1', artifactId: id, jpeg: new Uint8Array([0xff, 0xd8]) }),
      main.request('artifacts.watch', { panelId: 'panel-1', artifactId: id, lease: true }),
      main.request('artifacts.stateGet', { panelId: 'panel-1', artifactId: id, key: 'done' }),
      main.request('artifacts.stateSet', { panelId: 'panel-1', artifactId: id, key: 'done', json: 'true' }),
      main.request('artifacts.stateRemove', { panelId: 'panel-1', artifactId: id, key: 'done' }),
      main.request('artifacts.stateKeys', { panelId: 'panel-1', artifactId: id }),
      main.request('artifacts.stateClear', { panelId: 'panel-1', artifactId: id }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(asked).toEqual([]);
    ready();
    const [read, info, , , stateGet, stateSet, stateRemove, stateKeys, stateClear] = await answers;
    expect(read).toEqual({ bytes: new Uint8Array([1]) });
    expect(info).toEqual({ title: 'T', path: '/a/index.html' });
    expect([stateGet, stateSet, stateRemove, stateKeys, stateClear]).toEqual([{ json: 'true' }, 'quotaExceeded', { bytes: 0 }, { keys: ['done'], bytes: 8 }, { bytes: 0 }]);
    expect(asked.sort()).toEqual(['info', 'mayOpen', 'read', 'stateClear', 'stateGet done', 'stateKeys', 'stateRemove done', 'stateSet done true', 'thumbnailPut']);
  });

  it('send Fix with agent through the session, which decides its own prompt or, for an imported page, the composer', async () => {
    const { main, addChat } = start();
    const chat = addChat('panel-1', 'view-1');
    const asked: unknown[] = [];
    let imported = false;
    (chat.instance.session as unknown as { fixArtifactWithAgent: unknown }).fixArtifactWithAgent = async (artifactId: string, lines: readonly string[]) => {
      asked.push([artifactId, lines]);
      return imported ? { composer: 'From the artifact "T":\ne' } : { sent: 'prompt' };
    };
    const id = '0190a0b1-0000-7000-8000-000000000501.chart';
    expect(await main.request('artifacts.fixWithAgent', { panelId: 'panel-1', artifactId: id, lines: ['e'] })).toEqual({ sent: 'prompt' });
    imported = true;
    expect(await main.request('artifacts.fixWithAgent', { panelId: 'panel-1', artifactId: id, lines: ['e'] })).toEqual({ sent: 'composer' });
    expect(asked).toEqual([[id, ['e']], [id, ['e']]]);
    expect(H.order.filter((step) => step.startsWith('composer'))).toEqual(['composer panel-1 From the artifact "T":\ne']);
  });

  it("send a page's text by meta.json alone, an imported page's only to the composer, and relay the model call's access prompt and abort", async () => {
    const { main, addChat } = start();
    const chat = addChat('panel-1', 'view-1');
    const id = '0190a0b1-0000-7000-8000-000000000501.chart';
    let composerOnly = false;
    const queued: unknown[] = [];
    const session = chat.instance.session as unknown as Record<string, unknown>;
    session['artifacts'] = { fixTarget: async () => ({ title: 'T', composerOnly }), resetAccess: async () => void queued.push('reset'), access: async () => ({ grants: [{ kind: 'model' }] }) };
    session['queuePagePrompt'] = async (title: string, text: string) => { queued.push([title, text]); return true; };
    expect(await main.request('artifacts.sendToChat', { panelId: 'panel-1', artifactId: id, text: 'hi' })).toBe('sent');
    composerOnly = true;
    expect(await main.request('artifacts.sendToChat', { panelId: 'panel-1', artifactId: id, text: 'hi' })).toBe('composer');
    expect(queued).toHaveLength(1);
    expect(H.order.filter((step) => step.startsWith('composer'))).toEqual(['composer panel-1 From the artifact "T":\nhi']);
    expect(await main.request('artifacts.access', { panelId: 'panel-1', artifactId: id })).toEqual({ grants: [{ kind: 'model' }] });
    await main.request('artifacts.accessReset', { panelId: 'panel-1', artifactId: id });
    expect(queued.at(-1)).toBe('reset');

    const events: unknown[] = [];
    main.onEvent('artifacts.accessRequest', (event) => events.push(['request', event]));
    main.onEvent('artifacts.accessClosed', (event) => events.push(['closed', event]));
    session['artifactModelCall'] = (_artifactId: string, _request: unknown, announce: { opened: (id: string, access: unknown) => void; closed: (id: string) => void }, signal: AbortSignal) => {
      announce.opened('artifactaccess-1', { kind: 'model' });
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
        announce.closed('artifactaccess-1');
        reject(new Error('aborted'));
      }));
    };
    const stop = new AbortController();
    const call = main.request('artifacts.model', { panelId: 'panel-1', artifactId: id, prompt: 'p' }, stop.signal);
    await vi.waitFor(() => expect(events).toHaveLength(1));
    stop.abort();
    await expect(call).rejects.toThrow();
    await vi.waitFor(() => expect(events).toEqual([
      ['request', { panelId: 'panel-1', artifactId: id, promptId: 'artifactaccess-1', access: { kind: 'model' } }],
      ['closed', { panelId: 'panel-1', artifactId: id, promptId: 'artifactaccess-1' }],
    ]));
  });

  it("serve a page's tool call with its call id, tell main its tool ask apart from model asks, and list tool grants apart", async () => {
    const { main, addChat } = start();
    const chat = addChat('panel-1', 'view-1');
    const id = '0190a0b1-0000-7000-8000-000000000501.chart';
    const session = chat.instance.session as unknown as Record<string, unknown>;
    session['artifacts'] = { access: async () => ({ grants: [{ kind: 'model' }, { kind: 'tool', name: 'ForgeIssues' }, { kind: 'tool', name: 'search_issues', server: 'linear' }] }) };
    expect(await main.request('artifacts.access', { panelId: 'panel-1', artifactId: id })).toEqual({
      grants: [{ kind: 'model' }],
      tools: [{ kind: 'tool', name: 'ForgeIssues' }, { kind: 'tool', name: 'search_issues', server: 'linear' }],
    });
    session['artifacts'] = { access: async () => ({ grants: [{ kind: 'model' }] }) };
    expect(await main.request('artifacts.access', { panelId: 'panel-1', artifactId: id })).toEqual({ grants: [{ kind: 'model' }] });

    const events: unknown[] = [];
    main.onEvent('artifacts.accessRequest', (event) => events.push(['model', event]));
    main.onEvent('artifacts.toolAccessRequest', (event) => events.push(['tool', event]));
    main.onEvent('artifacts.accessClosed', (event) => events.push(['closed', event]));
    const calls: unknown[] = [];
    session['artifactToolCall'] = async (artifactId: string, callId: string, name: string, input: string, announce: { opened: (id: string, ask: unknown) => void; closed: (id: string) => void }) => {
      calls.push([artifactId, callId, name, input]);
      announce.opened('artifactaccess-2', { artifactId, title: 'T', access: { kind: 'tool', name: 'ForgeIssues' }, forge: 'github', everyCall: true });
      announce.closed('artifactaccess-2');
      return { text: '#1 Broken build' };
    };
    expect(await main.request('artifacts.toolCall', { panelId: 'panel-1', artifactId: id, callId: 'call-1', name: 'ForgeIssues', input: '{"state":"open"}' })).toEqual({ text: '#1 Broken build' });
    expect(calls).toEqual([[id, 'call-1', 'ForgeIssues', '{"state":"open"}']]);
    await vi.waitFor(() => expect(events).toEqual([
      ['tool', { panelId: 'panel-1', artifactId: id, promptId: 'artifactaccess-2', callId: 'call-1', access: { kind: 'tool', name: 'ForgeIssues' }, forge: 'github', everyCall: true }],
      ['closed', { panelId: 'panel-1', artifactId: id, promptId: 'artifactaccess-2' }],
    ]));
    session['artifactToolCall'] = async () => ({ refused: { message: 'Permission denied by a rule in your Damocles settings' } });
    expect(await main.request('artifacts.toolCall', { panelId: 'panel-1', artifactId: id, callId: 'call-2', name: 'ForgeIssues', input: '{}' })).toEqual({ refused: { message: 'Permission denied by a rule in your Damocles settings' } });
    await expect(main.request('artifacts.toolCall', { panelId: 'panel-1', artifactId: id, callId: 'call-3', name: 'ForgeIssues', input: `{"q":"${'x'.repeat(64 * 1024)}"}` })).rejects.toThrow('Core protocol violation');
  });

  it('refuse a saved state key or value past the wire bounds before core sees it', async () => {
    const { main, addChat } = start();
    addChat('panel-1', 'view-1');
    const id = '0190a0b1-0000-7000-8000-000000000501.chart';
    await expect(main.request('artifacts.stateGet', { panelId: 'panel-1', artifactId: id, key: 'a\u0000' })).rejects.toThrow('Core protocol violation');
    await expect(main.request('artifacts.stateSet', { panelId: 'panel-1', artifactId: id, key: 'a', json: 'x'.repeat(5 * 1024 * 1024 + 1) })).rejects.toThrow('Core protocol violation');
  });

  it('hold no lease and start no watch for a chat that closed while its access was being checked', async () => {
    const { main, addChat } = start();
    const chat = addChat('panel-1', 'view-1');
    let allow!: (allowed: boolean) => void;
    (chat.instance.session as unknown as { artifacts: unknown }).artifacts = { mayOpen: () => new Promise<boolean>((resolve) => { allow = resolve; }) };
    const watch = main.request('artifacts.watch', { panelId: 'panel-1', artifactId: '0190a0b1-0000-7000-8000-000000000501.chart', lease: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    H.panels.clear();
    allow(true);
    await expect(watch).rejects.toThrow('The chat is not loaded');
    expect(H.fileWatches).toEqual([]);
  });

  it('refuse a chat that closed before its first ready', async () => {
    const { main, addChat } = start();
    addChat('panel-1', 'view-1');
    let ready!: () => void;
    H.readied = new Promise<void>((resolve) => { ready = resolve; });
    const info = main.request('artifacts.info', { panelId: 'panel-1', artifactId: '0190a0b1-0000-7000-8000-000000000501.chart' });
    H.panels.clear();
    ready();
    await expect(info).rejects.toThrow('The chat is not loaded');
  });
});

describe("a chat's artifact bundles", () => {
  const ID = '0190a0b1-0000-7000-8000-000000000501.chart';
  const SUMMARY = { kind: 'artifact', title: 'Chart', versions: 2, size: 3, exportedAt: 1, appVersion: '3.7.0', includesState: false, tools: [], chatId: 's-1', name: 'chart-0a1b2c3d', folder: '/home/a/chart-0a1b2c3d' };

  it('export through the chat\'s session once its first ready was handled, with this core\'s version, then chunk until ended', async () => {
    const { main, addChat } = start();
    const chat = addChat('panel-1', 'view-1');
    const asked: unknown[] = [];
    (chat.instance.session as unknown as { artifacts: unknown }).artifacts = {
      exportArtifact: async (artifactId: string, request: unknown) => {
        asked.push([artifactId, request]);
        return { bytes: new Uint8Array([1, 2, 3]), fileName: 'chart.damocles-artifact' };
      },
    };
    let ready!: () => void;
    H.readied = new Promise<void>((resolve) => { ready = resolve; });
    const started = main.request('artifacts.exportStart', { panelId: 'panel-1', artifactId: ID, format: 'bundle', includeState: true });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(asked).toEqual([]);
    ready();
    const answer = await started;
    expect(asked).toEqual([[ID, { format: 'bundle', includeState: true, appVersion: '3.7.0' }]]);
    expect(answer).toMatchObject({ size: 3, fileName: 'chart.damocles-artifact' });
    const { transferId } = answer as { transferId: string };
    expect(await main.request('bundles.chunk', { transferId, index: 0 })).toEqual({ bytes: new Uint8Array([1, 2, 3]) });
    expect(await main.request('bundles.chunk', { transferId, index: 1 })).toBeUndefined();
    await main.request('bundles.end', { transferId });
    expect(await main.request('bundles.chunk', { transferId, index: 0 })).toBeUndefined();
  });

  it('pass a standalone page the look and the saved state box, and refuse a look value outside its token\'s format before core sees it', async () => {
    const { main, addChat } = start();
    const chat = addChat('panel-1', 'view-1');
    const asked: unknown[] = [];
    (chat.instance.session as unknown as { artifacts: unknown }).artifacts = {
      exportArtifact: async (_artifactId: string, request: unknown) => {
        asked.push(request);
        return undefined;
      },
    };
    const palette = Object.fromEntries(ARTIFACT_THEME_VARS.map(([, token]) => [token, token === '--d-font' || token === '--d-mono' ? 'monospace' : token.endsWith('-size') ? '13px' : '#112233']));
    expect(await main.request('artifacts.exportStart', { panelId: 'panel-1', artifactId: ID, format: 'html', includeState: true, look: { kind: 'light', palette } })).toBeUndefined();
    expect(asked).toEqual([{ format: 'html', includeState: true, look: { kind: 'light', palette } }]);
    await expect(main.request('artifacts.exportStart', { panelId: 'panel-1', artifactId: ID, format: 'html', includeState: false, look: { kind: 'light', palette: { ...palette, '--d-font': 'x; } * { background: url(https://x.example)' } } })).rejects.toThrow('Core protocol violation');
  });

  it('import in sequential chunks, prepare once for one chat, and commit only for that chat, the import taken either way', async () => {
    const { main, addChat } = start();
    const chat = addChat('panel-1', 'view-1');
    const asked: unknown[] = [];
    (chat.instance.session as unknown as { artifacts: unknown }).artifacts = {
      prepareImport: async (bytes: Uint8Array, fileName: string) => {
        asked.push(['prepare', [...bytes], fileName]);
        return { summary: SUMMARY, prepared: { chatId: 's-1', name: 'chart-0a1b2c3d', file: fileName, bundle: {} } };
      },
      commitImport: async (prepared: { name: string }) => {
        asked.push(['commit', prepared.name]);
        return { artifactId: `s-1.${prepared.name}`, title: 'Chart' };
      },
    };
    const importOf = async (): Promise<string> => {
      const started = await main.request('bundles.importStart', { size: 3 });
      const { importId } = started as { importId: string };
      expect(await main.request('bundles.importChunk', { importId, index: 0, bytes: new Uint8Array([7, 8, 9]) })).toBe(true);
      return importId;
    };
    const first = await importOf();
    expect(await main.request('bundles.importPrepare', { importId: first, panelId: 'panel-1', fileName: 'chart.damocles-artifact' })).toEqual(SUMMARY);
    expect(await main.request('bundles.importPrepare', { importId: first, panelId: 'panel-1', fileName: 'chart.damocles-artifact' })).toBeUndefined();
    // a commit naming another chat leaves the import held for its own chat's commit, which takes it once
    expect(await main.request('bundles.importCommit', { importId: first, panelId: 'panel-2' })).toBeUndefined();
    expect(await main.request('bundles.importCommit', { importId: first, panelId: 'panel-1' })).toEqual({ artifactId: 's-1.chart-0a1b2c3d', title: 'Chart' });
    expect(await main.request('bundles.importCommit', { importId: first, panelId: 'panel-1' })).toBeUndefined();
    expect(asked).toEqual([['prepare', [7, 8, 9], 'chart.damocles-artifact'], ['commit', 'chart-0a1b2c3d']]);
    expect(await main.request('bundles.importStart', { size: 200 * 1024 * 1024 })).toMatchObject({ refused: { message: 'This file is larger than {0} MB, the most Damocles reads.' } });
  });

  it('prepare and commit a design import through its own calls, and never commit it through the artifact one or the reverse', async () => {
    const { main, addChat } = start();
    const chat = addChat('panel-1', 'view-1');
    const design = { kind: 'design', title: 'Dashboard', version: 4, versions: [{ version: 4, finishedAt: 1 }], decisions: 2, screens: 1, size: 1, exportedAt: 1, appVersion: '3.8.0', includesReferences: false, chatId: 's-1', name: 'dashboard-i0a1b2c3d', folder: '/d' };
    const session = chat.instance.session as unknown as { design: Record<string, unknown> };
    session.design = {
      ...session.design,
      prepareImport: async () => ({ summary: design, prepared: { kind: 'design', chatId: 's-1', name: design.name, file: 'd.damocles-design', bundle: {} } }),
      commitImport: async (prepared: { name: string }) => ({ designId: `s-1.${prepared.name}`, title: 'Dashboard' }),
      designVersions: async (designId: string) => (designId === 's-1.design' ? { title: 'Dashboard', versions: [] } : undefined),
    };
    const importOf = async (): Promise<string> => {
      const { importId } = await main.request('bundles.importStart', { size: 1 }) as { importId: string };
      await main.request('bundles.importChunk', { importId, index: 0, bytes: new Uint8Array([1]) });
      return importId;
    };
    const first = await importOf();
    expect(await main.request('design.importPrepare', { importId: first, panelId: 'panel-1', fileName: 'd.damocles-design' })).toEqual(design);
    expect(await main.request('bundles.importCommit', { importId: first, panelId: 'panel-1' })).toBeUndefined();
    expect(await main.request('design.importCommit', { importId: first, panelId: 'panel-1' })).toEqual({ designId: 's-1.dashboard-i0a1b2c3d', title: 'Dashboard' });
    expect(await main.request('design.versions', { panelId: 'panel-1', designId: 's-1.design' })).toMatchObject({ title: 'Dashboard' });
    expect(await main.request('design.versions', { panelId: 'panel-1', designId: 'other.design' })).toBeUndefined();
  });

  it('build a design\'s pages with the request\'s signal, report each page by its export id, and hold the zip for bundles.chunk only while the asker waits', async () => {
    const { main, addChat } = start();
    const chat = addChat('panel-1', 'view-1');
    const signals: AbortSignal[] = [];
    const session = chat.instance.session as unknown as { design: Record<string, unknown> };
    session.design = {
      ...session.design,
      exportPages: async (designId: string, version: number, screens: readonly string[], includeStates: boolean, onProgress: (built: number, total: number, page: string) => void, signal: AbortSignal) => {
        signals.push(signal);
        if (designId !== 's-1.design') return undefined;
        if (version === 9) return { refused: { message: 'This design has no version {0}.', args: ['9'] } };
        if (version === 8) return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true }));
        // the zip is made, and only then does the asker give up
        if (version === 7) return new Promise((resolve) => signal.addEventListener('abort', () => resolve({ bytes: new Uint8Array([7]), fileName: 'late.zip' }), { once: true }));
        expect([screens, includeStates]).toEqual([['S1-home:0123456789ab'], true]);
        onProgress(1, 2, 'Home');
        onProgress(2, 2, 'Home');
        return { bytes: new Uint8Array([4, 5, 6]), fileName: 'shop-v2-html.zip' };
      },
    };
    const progress: unknown[] = [];
    main.onEvent('design.exportPages.progress', (event) => progress.push(event));
    const exportId = 'a'.repeat(32);
    const params = { panelId: 'panel-1', designId: 's-1.design', version: 2, screens: ['S1-home:0123456789ab'], includeStates: true, exportId };
    const made = await main.request('design.exportPages', params, new AbortController().signal) as { transferId: string; size: number; fileName: string };
    expect(made).toMatchObject({ size: 3, fileName: 'shop-v2-html.zip' });
    expect(progress).toEqual([{ exportId, built: 1, total: 2, page: 'Home' }, { exportId, built: 2, total: 2, page: 'Home' }]);
    expect(await main.request('bundles.chunk', { transferId: made.transferId, index: 0 })).toEqual({ bytes: new Uint8Array([4, 5, 6]) });
    expect(await main.request('design.exportPages', { ...params, version: 9 })).toEqual({ refused: { message: 'This design has no version {0}.', args: ['9'] } });
    expect(await main.request('design.exportPages', { ...params, designId: 'other.design' })).toBeUndefined();
    const cancel = new AbortController();
    const cancelled = main.request('design.exportPages', { ...params, version: 8 }, cancel.signal);
    await vi.waitFor(() => expect(signals).toHaveLength(4));
    cancel.abort();
    await expect(cancelled).rejects.toThrow();
    expect(signals[3]!.aborted).toBe(true);
    const offer = vi.spyOn(BundleTransfers.prototype, 'offer');
    const late = new AbortController();
    const built = main.request('design.exportPages', { ...params, version: 7 }, late.signal);
    await vi.waitFor(() => expect(signals).toHaveLength(5));
    late.abort();
    await expect(built).rejects.toThrow();
    await vi.waitFor(() => expect(signals[4]!.aborted).toBe(true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(offer).not.toHaveBeenCalled();
    offer.mockRestore();
  });

  it('drop an import whose summary is a refusal, and one cancelled', async () => {
    const { main, addChat } = start();
    const chat = addChat('panel-1', 'view-1');
    (chat.instance.session as unknown as { artifacts: unknown }).artifacts = {
      prepareImport: async () => ({ summary: { kind: 'newer', schemaVersion: 2, supported: 1 } }),
      commitImport: async () => {
        throw new Error('not prepared');
      },
    };
    const { importId } = await main.request('bundles.importStart', { size: 1 }) as { importId: string };
    await main.request('bundles.importChunk', { importId, index: 0, bytes: new Uint8Array([1]) });
    expect(await main.request('bundles.importPrepare', { importId, panelId: 'panel-1', fileName: 'a.damocles-artifact' })).toEqual({ kind: 'newer', schemaVersion: 2, supported: 1 });
    expect(await main.request('bundles.importCommit', { importId, panelId: 'panel-1' })).toBeUndefined();
    const cancelled = await main.request('bundles.importStart', { size: 1 }) as { importId: string };
    await main.request('bundles.importCancel', { importId: cancelled.importId });
    expect(await main.request('bundles.importChunk', { importId: cancelled.importId, index: 0, bytes: new Uint8Array([1]) })).toBe(false);
  });
});
