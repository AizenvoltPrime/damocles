import * as path from 'path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { vi } from 'vitest';
import { PanelManager } from '../panel-manager';
import { ERROR_PAGE_STRINGS } from '../../../shared/panel-html';
import { createFakePlatform, type FakePlatform, type FakePlatformInit } from '../../../__mocks__/fake-platform';
import type { PanelSettingsSetup } from '../chat-setup';
import { WorkspaceFolderRegistry } from '../../workspace-folders/folder-registry';
import type { FolderTarget } from '../../workspace-folders/folder-registry';
import type { ChatSession } from '../../chat-session';
import type { DesignSeed } from '../../design/tools/start-design';
import type { ChatActivity, TurnOutcome } from '../../pi-session/session-state';
import type { AttachedView, HostInstance, ViewJoinGate } from '../types';
import type { PanelHost } from '../../../platform/window-service';
import type { Platform } from '../../../platform/platform';
import type { ExtensionToWebviewMessage, WebviewToExtensionMessage } from '../../../shared/types/messages';
import type { EffortLevel } from '../../../shared/types/settings';

/** A `PanelManager` over fake webview hosts and fake sessions, with a real registry and permission handler. */

/** A test's stand-in for the request's actor: what a routed message records it was handled under. */
export const handlingContext: AsyncLocalStorage<string> = new AsyncLocalStorage<string>();

/** A session worktree of a chat that never had one: no state is published and nothing is read-only. */
export function inertSessionWorktree(): ChatSession['worktree'] {
  return {
    bindPanel: () => undefined,
    setListener: () => undefined,
    publish: () => undefined,
    readOnly: () => false,
    inLiveWorktree: () => undefined,
    entry: () => undefined,
    record: () => undefined,
    place: () => 'project',
  } as unknown as ChatSession['worktree'];
}

/** The design facts of a chat with no design role and no link. */
export function inertSessionDesign(): ChatSession['design'] {
  return { role: () => undefined, ownLink: () => undefined, isDesignChat: () => false } as unknown as ChatSession['design'];
}

export interface FakeSession {
  cwd: string;
  /** The design seed the panel manager created this session with, when it is a new design chat. */
  designSeed: DesignSeed | undefined;
  /** The session id `currentSessionId` reports once `initializeEarly` started it. */
  currentSessionId: string | null;
  conversation: boolean;
  /** The stored session this session is on or will open, as `persistenceSessionId` reports it. */
  storedId: string | null;
  readonly persistenceSessionId: string | null;
  readonly storedSessionId: string | null;
  /** The panel manager's activity forwarding while this session is bound, else null. */
  activityListener: ((activity: ChatActivity) => void) | null;
  setActivityListener: (listener: ((activity: ChatActivity) => void) | null) => void;
  setTurnSettledListener: (listener: ((outcome: TurnOutcome) => void) | null) => void;
  setChatChangesListener: (listener: unknown) => void;
  holdsSession: (sessionId: string) => boolean;
  setResumeSession: ReturnType<typeof vi.fn>;
  openResumeTarget: ReturnType<typeof vi.fn>;
  seedCheckpoints: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
  initializeEarly: ReturnType<typeof vi.fn>;
  setPermissionMode: ReturnType<typeof vi.fn>;
  hasConversation: () => boolean;
  reset: ReturnType<typeof vi.fn>;
  clear: ReturnType<typeof vi.fn>;
  /** True for a panel created with a design seed until a test sets it otherwise. */
  isDesignConversation: ReturnType<typeof vi.fn>;
  getToolStatus: () => object;
  setMcpStatusListener: () => void;
  /** The panel token the manager last handed this session, as PiSession records it for its lease owner records. */
  panelToken: string | null;
  setPanelToken: (token: string | null) => void;
  worktree: ChatSession['worktree'];
  design: ChatSession['design'];
  publishDesignState: ReturnType<typeof vi.fn>;
  /** Answers what the claim it is given answers; a test sets what it does. */
  takeNewChatModel: ReturnType<typeof vi.fn>;
}

export interface FakeHost extends PanelHost {
  posted: ExtensionToWebviewMessage[];
  title: string;
  folderLabel: string | undefined;
  send(message: WebviewToExtensionMessage): void;
  // a message from one view of a panel several views show
  sendFrom(message: WebviewToExtensionMessage, viewKey: string): void;
  closeFromUser(): void;
}

/** A host whose panel several views show: posts to one view, and to every view but some, are recorded apart. */
export interface FakeMultiViewHost extends FakeHost {
  readonly toView: Map<string, ExtensionToWebviewMessage[]>;
  readonly except: Array<{ readonly message: ExtensionToWebviewMessage; readonly except: readonly string[] }>;
}

export function makeMultiViewHost(): FakeMultiViewHost {
  const host = makeFakeHost() as FakeMultiViewHost;
  const views = new Map<string, PanelHost>();
  Object.assign(host, {
    toView: new Map<string, ExtensionToWebviewMessage[]>(),
    except: [],
    viewHost: (viewKey: string): PanelHost => {
      let view = views.get(viewKey);
      if (!view) {
        view = Object.assign(Object.create(host) as PanelHost, {
          panelHost: host,
          postMessage: (m: unknown) => {
            host.toView.set(viewKey, [...(host.toView.get(viewKey) ?? []), m as ExtensionToWebviewMessage]);
            return Promise.resolve(true);
          },
        });
        views.set(viewKey, view);
      }
      return view;
    },
    postMessageExcept: (m: unknown, keys: readonly string[]) => {
      host.except.push({ message: m as ExtensionToWebviewMessage, except: keys });
      return Promise.resolve(true);
    },
  });
  return host;
}

export function makeFakeHost(): FakeHost {
  const messageCbs: Array<(m: unknown, viewKey?: string) => void> = [];
  const disposeCbs: Array<() => void> = [];
  const host: FakeHost = {
    posted: [],
    title: 'Damocles',
    folderLabel: undefined,
    visible: true,
    active: true,
    retainsContextWhenHidden: true,
    column: 1,
    cspSource: '',
    themeCssSource: () => '',
    setHtml: () => undefined,
    errorPageStrings: () => ERROR_PAGE_STRINGS,
    postMessage: (m) => {
      host.posted.push(m as ExtensionToWebviewMessage);
      return Promise.resolve(true);
    },
    onMessage: (cb) => {
      messageCbs.push(cb);
      return { dispose: () => undefined };
    },
    onDispose: (cb) => {
      disposeCbs.push(cb);
      return { dispose: () => undefined };
    },
    onDidChangeViewState: () => ({ dispose: () => undefined }),
    asResourceUri: (absolutePath) => absolutePath,
    setIcon: () => undefined,
    setTitle: (title) => { host.title = title; },
    reveal: () => undefined,
    close: () => undefined,
    setFolderLabel: (label) => {
      host.folderLabel = label;
      host.title = label === undefined ? 'Damocles' : `Damocles · ${label}`;
    },
    send: (m) => { for (const cb of [...messageCbs]) cb(m); },
    sendFrom: (m, viewKey) => { for (const cb of [...messageCbs]) cb(m, viewKey); },
    closeFromUser: () => { for (const cb of [...disposeCbs]) cb(); },
  };
  return host;
}

export function folderEntry(fsPath: string, name = path.basename(fsPath)) {
  return { uri: { fsPath, scheme: 'file' }, name, index: 0 };
}

export interface Harness {
  manager: PanelManager;
  platform: FakePlatform;
  registry: WorkspaceFolderRegistry;
  sessions: FakeSession[];
  /** Every webview message the router received, with the session the panel held at that moment. */
  routed: Array<{ message: WebviewToExtensionMessage; panelId: string; session: ChatSession | undefined; view?: AttachedView; viewKey?: string; context?: string }>;
  released: string[];
  /** A folder key here makes its release reject with that error, after it is recorded in `released`. */
  releaseErrors: Map<string, Error>;
  folderStatePushes: HostInstance[];
  /** Resolves the next session creation; creation waits while set. */
  holdCreation: { gate: Promise<void> | null };
  /** The router's handling of a `ready` stays pending while set, as a restore that is still replaying does. */
  holdReady: { gate: Promise<void> | null };
  /** Each session creation takes the next error from the front and rejects with it, while any remain. */
  failCreation: { errors: Error[] };
  /** Awaited inside `sendFolderState`, so a test can act while the switch is re-pushing folder state. */
  holdFolderState: { gate: Promise<void> | null };
  /** The folder key each `getInitialMessages` call was asked about, in order. */
  initialMessageFolders: string[];
  /** How many times the manager reported a change of the last-focused panel or its folder. */
  activePanelChanges: { count: number };
  setFolders(folders: ReturnType<typeof folderEntry>[]): void;
  target(fsPath: string): FolderTarget;
  instance(panelId: string): HostInstance;
  dispose(): void;
}

export interface HarnessOptions {
  /** Builds each panel's session in place of a fake one; such a session is not listed in `sessions`. */
  readonly createSession?: (folder: FolderTarget) => ChatSession;
  readonly loadHistory?: (cwd: string, sessionId: string, host: PanelHost, session: ChatSession) => Promise<string[] | null>;
  /** The router's views.join; the default posts nothing. */
  readonly joinView?: (panelId: string, gate: ViewJoinGate, host: PanelHost) => Promise<void>;
  /** The router's handling of each message, after it is recorded in `routed`; the default handles none. */
  readonly handleWebviewMessage?: (message: WebviewToExtensionMessage, panelId: string, view?: AttachedView, viewKey?: string) => Promise<void>;
  /** The settings manager's sends of a panel's settings and thinking state; the defaults post nothing. */
  readonly sendCurrentSettings?: (host: PanelHost) => Promise<void>;
  readonly sendThinkingForPanel?: (host: PanelHost, panelId: string) => void;
  /** The router's language for a device's views; English by default. */
  readonly languagePreference?: (clientId?: string) => string;
  /** The model, effort and thinking a chat chose for itself, as the settings manager answers them; none by default. */
  readonly panelSettings?: (panelId: string) => PanelSettingsSetup;
  /** The model a chat runs; one fixed model by default. */
  readonly activeModel?: (panelId: string) => string;
  /** The settings manager's choice of a chat's effort for a model; it takes any by default. */
  readonly setPanelEffort?: (panelId: string, model: string, effort: EffortLevel) => void;
  readonly settings?: FakePlatformInit['settings'];
  /** A daemon's core: the clients' mirrors its host policy reads; none on a local core. */
  readonly remote?: Platform['remote'];
  /** The model a new chat starts on; undefined (the factory default) by default. */
  readonly newChatModel?: () => string | undefined;
  readonly initPanelModel?: (panelId: string, taken?: string) => void;
  readonly cleanupPanelThinking?: (panelId: string) => void;
}

export function createHarness(initial: ReturnType<typeof folderEntry>[], options: HarnessOptions = {}): Harness {
  const openFolders = (folders: ReturnType<typeof folderEntry>[]) => folders.map((f) => ({ fsPath: f.uri.fsPath, name: f.name }));
  const platform: FakePlatform = { ...createFakePlatform({ folders: openFolders(initial), ...(options.settings ? { settings: options.settings } : {}) }), ...(options.remote ? { remote: options.remote } : {}) };
  const registry = new WorkspaceFolderRegistry(platform.workspaceFolders, platform.state.workspace, platform.fileWatchers);

  const sessions: FakeSession[] = [];
  const routed: Harness['routed'] = [];
  const released: string[] = [];
  const releaseErrors = new Map<string, Error>();
  const folderStatePushes: HostInstance[] = [];
  const holdCreation: Harness['holdCreation'] = { gate: null };
  const holdReady: Harness['holdReady'] = { gate: null };
  const failCreation: Harness['failCreation'] = { errors: [] };
  const holdFolderState: Harness['holdFolderState'] = { gate: null };
  const initialMessageFolders: string[] = [];
  const activePanelChanges = { count: 0 };
  const manager: PanelManager = new PanelManager({
    platform,
    languagePreference: options.languagePreference ?? (() => 'en'),
    folderRegistry: registry,
    createSessionForPanel: async (_host, _ph, _panelId, folder, _forkContext, designSeed) => {
      if (holdCreation.gate) await holdCreation.gate;
      const error = failCreation.errors.shift();
      if (error) throw error;
      if (options.createSession) return options.createSession(folder);
      const session: FakeSession = {
        cwd: folder.fsPath,
        designSeed,
        currentSessionId: null,
        conversation: false,
        storedId: null,
        get persistenceSessionId() { return session.storedId; },
        get storedSessionId() { return session.storedId; },
        activityListener: null,
        setActivityListener: (listener) => {
          session.activityListener = listener;
          listener?.({ state: 'idle', pendingKinds: [], pendingPrompts: [], background: false });
        },
        setTurnSettledListener: () => undefined,
        setChatChangesListener: () => undefined,
        holdsSession: (id) => session.storedId === id,
        setResumeSession: vi.fn((id: string | null) => { session.storedId = id; }),
        // Binds the target it still holds, as PiSession does once pi installed it.
        openResumeTarget: vi.fn(async (id: string) => (session.storedId === id ? { kind: 'switched' as const } : { kind: 'cancelled' as const })),
        seedCheckpoints: vi.fn(),
        dispose: vi.fn(async () => undefined),
        initializeEarly: vi.fn(async () => { session.currentSessionId ??= `started-${sessions.indexOf(session)}`; }),
        setPermissionMode: vi.fn(async () => undefined),
        hasConversation: () => session.conversation,
        reset: vi.fn(),
        clear: vi.fn(() => true),
        isDesignConversation: vi.fn(async () => session.designSeed !== undefined),
        getToolStatus: () => ({}),
        setMcpStatusListener: () => undefined,
        panelToken: null,
        setPanelToken: (token) => { session.panelToken = token; },
        worktree: inertSessionWorktree(),
        design: inertSessionDesign(),
        publishDesignState: vi.fn(),
        takeNewChatModel: vi.fn(async (_model: string | undefined, claim: () => boolean) => claim()),
      };
      sessions.push(session);
      return session as unknown as ChatSession;
    },
    handleWebviewMessage: async (message, panelId, view, viewKey) => {
      const context = handlingContext.getStore();
      routed.push({ message, panelId, session: manager.getPanels().get(panelId)?.session, ...(view ? { view } : {}), ...(viewKey !== undefined ? { viewKey } : {}), ...(context !== undefined ? { context } : {}) });
      if (message.type === 'ready' && holdReady.gate) await holdReady.gate;
      await options.handleWebviewMessage?.(message, panelId, view, viewKey);
    },
    joinView: options.joinView ?? (async () => undefined),
    sendCurrentSettings: options.sendCurrentSettings ?? (async () => undefined),
    getStoredSessions: async () => ({ sessions: [], hasMore: false, nextOffset: 0 }),
    invalidateSessionsCache: () => undefined,
    initPanelModel: options.initPanelModel ?? (() => undefined),
    newChatModel: options.newChatModel ?? (() => undefined),
    cleanupPanelModel: () => undefined,
    cleanupPanelThinking: options.cleanupPanelThinking ?? (() => undefined),
    sendThinkingForPanel: options.sendThinkingForPanel ?? (() => undefined),
    getInitialMessages: (folder) => { initialMessageFolders.push(folder.key); return []; },
    onActivePanelChanged: () => { activePanelChanges.count++; },
    inheritSettingsFromPanel: () => undefined,
    loadHistory: options.loadHistory ?? (async () => []),
    storedSessionsOf: async () => [],
    completeStoredSessionsOf: async () => [],
    describeSkill: async () => undefined,
    panelSettings: options.panelSettings ?? (() => ({})),
    activeModel: options.activeModel ?? (() => 'anthropic/claude-sonnet-4-5'),
    setPanelEffort: options.setPanelEffort ?? (() => undefined),
    sendFolderState: async (instance) => {
      folderStatePushes.push(instance);
      if (holdFolderState.gate) await holdFolderState.gate;
    },
    releaseFolder: async (key) => {
      released.push(key);
      const error = releaseErrors.get(key);
      if (error) throw error;
    },
  });

  return {
    manager,
    platform,
    registry,
    sessions,
    routed,
    released,
    releaseErrors,
    folderStatePushes,
    holdCreation,
    holdReady,
    failCreation,
    holdFolderState,
    initialMessageFolders,
    activePanelChanges,
    setFolders: (folders) => platform.workspaceFolders.setFolders(openFolders(folders)),
    target: (fsPath) => {
      const found = registry.targets().find((t) => t.fsPath === fsPath);
      if (!found) throw new Error(`no target for ${fsPath}`);
      return found;
    },
    instance: (panelId) => {
      const found = manager.getPanels().get(panelId);
      if (!found) throw new Error(`no panel ${panelId}`);
      return found;
    },
    dispose: () => {
      manager.dispose();
      registry.dispose();
    },
  };
}

export function lastFolderUpdate(host: FakeHost): Extract<ExtensionToWebviewMessage, { type: 'workspaceFolderUpdate' }> | undefined {
  const updates = host.posted.filter((m): m is Extract<ExtensionToWebviewMessage, { type: 'workspaceFolderUpdate' }> => m.type === 'workspaceFolderUpdate');
  return updates.at(-1);
}
