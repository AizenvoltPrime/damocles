// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import { createApp, defineComponent, ref } from 'vue';
import { mount } from '@vue/test-utils';
import { createHandlerRegistry } from '../../handler-registry';
import type { HandlerRegistry, HandlerContext, StoreContext } from '../../types';
import { i18n } from '@/i18n';
import { useUIStore } from '@/stores/useUIStore';
import { useStreamingStore } from '@/stores/useStreamingStore';
import { useSubagentStore } from '@/stores/useSubagentStore';
import { useSessionStore } from '@/stores/useSessionStore';
import { useQuestionStore } from '@/stores/useQuestionStore';
import { useFormStore } from '@/stores/useFormStore';
import { usePermissionStore } from '@/stores/usePermissionStore';
import { usePlanViewStore } from '@/stores/usePlanViewStore';
import { useContextInjectionStore } from '@/stores/useContextInjectionStore';
import { useContextUsageStore } from '@/stores/useContextUsageStore';
import { useSubscriptionUsageStore } from '@/stores/useSubscriptionUsageStore';
import { useElicitationStore } from '@/stores/useElicitationStore';
import { useBtwStore } from '@/stores/useBtwStore';
import { useTeamStore } from '@/stores/useTeamStore';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useMemoryStore } from '@/stores/useMemoryStore';
import { useCompassStore } from '@/stores/useCompassStore';
import { useForgeRefusalStore } from '@/stores/useForgeRefusalStore';
import { useMessageHandler } from '../../index';
import type { ExtensionToWebviewMessage, WorktreeStateData } from '@shared/types/messages';
import type { StoredSession } from '@shared/types/session';
import type { WorkspaceFolderInfo } from '@shared/types/workspace-folders';

const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() }));
vi.mock('vue-sonner', () => ({ toast: toastMock }));

/**
 * A session reset must close whatever tool overlay was open.
 *
 * The expanded tool id used to live on `useStreamingStore`, so `streamingStore.$reset()` cleared it for
 * free at both reset sites. It lives on `useUIStore` now, and these handlers never call
 * `uiStore.$reset()`, so the clearing has to be an explicit `uiStore.collapseTool()` in each handler.
 * Without it a stale id survives a session switch and can later resolve against an unrelated call that
 * happens to carry the same id. Both reset sites are driven, because each adds its own steps around the
 * shared reset.
 */

function context(): HandlerContext {
  const stores = {
    uiStore: useUIStore(),
    streamingStore: useStreamingStore(),
    sessionStore: useSessionStore(),
    subagentStore: useSubagentStore(),
    questionStore: useQuestionStore(),
    formStore: useFormStore(),
    permissionStore: usePermissionStore(),
    planViewStore: usePlanViewStore(),
    contextInjectionStore: useContextInjectionStore(),
    contextUsageStore: useContextUsageStore(),
    subscriptionUsageStore: useSubscriptionUsageStore(),
    elicitationStore: useElicitationStore(),
    btwStore: useBtwStore(),
    teamStore: useTeamStore(),
    settingsStore: useSettingsStore(),
    memoryStore: useMemoryStore(),
    compassStore: useCompassStore(),
  } as unknown as StoreContext;

  let state: Record<string, unknown> = {};
  return {
    stores,
    refs: { chatInputRef: { value: null } },
    bridge: {
      postMessage: vi.fn(),
      getState: <T,>() => state as T,
      setState: <T,>(next: T) => {
        state = next as Record<string, unknown>;
      },
    },
  } as unknown as HandlerContext;
}

/** `createHandlerRegistry` calls `useI18n()`, which is only legal inside a component `setup`. */
function buildRegistry(): HandlerRegistry {
  let registry!: HandlerRegistry;
  const app = createApp({
    setup() {
      registry = createHandlerRegistry();
      return () => null;
    },
  });
  app.use(i18n);
  app.mount(document.createElement('div'));
  app.unmount();
  return registry;
}

function dispatch(msg: ExtensionToWebviewMessage, ctx: HandlerContext): void {
  const handler = buildRegistry()[msg.type] as
    | ((m: ExtensionToWebviewMessage, c: HandlerContext) => void)
    | undefined;
  if (!handler) throw new Error(`no handler registered for ${msg.type}`);
  handler(msg, ctx);
}

describe('a session reset closing the open tool overlay', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it.each([
    ['sessionCleared', { type: 'sessionCleared' } as const],
    ['conversationCleared', { type: 'conversationCleared' } as const],
  ])('%s clears the expanded tool', (_name, msg) => {
    const ctx = context();
    const uiStore = ctx.stores.uiStore;
    uiStore.expandTool('t-1', 'subagent');

    dispatch(msg, ctx);

    expect(uiStore.expandedToolId).toBeNull();
    expect(uiStore.expandedToolSource).toBeNull();
  });

  it.each([
    ['sessionCleared', { type: 'sessionCleared' } as const],
    ['conversationCleared', { type: 'conversationCleared' } as const],
  ])('%s drops the refused-git notices, which are never stored or replayed', (_name, msg) => {
    const ctx = context();
    dispatch({ type: 'forgeShellRefused', toolCallId: 't-1', serverId: 'gitlab.com', serverLabel: 'gitlab.com', project: 'app', account: null, reason: 'noAccount' }, ctx);
    expect(useForgeRefusalStore().refusals.has('t-1')).toBe(true);

    dispatch(msg, ctx);

    expect(useForgeRefusalStore().refusals.size).toBe(0);
  });
});

describe('resumeAccepted', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('clears the shown conversation and selects the accepted one under its stored name', () => {
    // Selecting from history no longer clears the panel up front, so this is the only place it happens.
    const ctx = context();
    const { sessionStore, streamingStore } = ctx.stores;
    const stored: StoredSession = { id: 's-x', timestamp: 1, preview: 'first prompt', customTitle: 'Refactor' };
    sessionStore.updateStoredSessions([stored], true, false, 1);
    streamingStore.addUserMessage('the conversation on screen');

    dispatch({ type: 'resumeAccepted', sessionId: 's-x' }, ctx);

    expect(streamingStore.messages).toEqual([]);
    expect(sessionStore.selectedSessionId).toBe('s-x');
    expect(sessionStore.selectedSessionName).toBe('Refactor');
    expect(sessionStore.currentResumedSessionId).toBe('s-x');
    expect(ctx.bridge.getState()).toMatchObject({ sessionId: 's-x', sessionName: 'Refactor' });
  });
});

/** Core refuses a send that names a conversation the panel did not open (docs/invariants.md "A send names its conversation"). */
describe('the conversation a send names before its session starts', () => {
  beforeEach(() => setActivePinia(createPinia()));

  /** A restored panel names its saved conversation from mount. */
  function restoring(): HandlerContext {
    const ctx = context();
    ctx.stores.sessionStore.setSelectedSession('s-saved', 'Saved');
    ctx.stores.sessionStore.setResumedSession('s-saved');
    ctx.bridge.setState({ sessionId: 's-saved', sessionName: 'Saved' });
    return ctx;
  }

  it('stays the replayed conversation from the replay clearing the panel through its done', () => {
    const ctx = restoring();

    dispatch({ type: 'sessionCleared', sessionId: 's-saved' }, ctx);
    expect(ctx.stores.sessionStore.sendTargetSessionId).toBe('s-saved');
    dispatch({ type: 'done', data: { type: 'result', session_id: 's-saved', is_done: true } }, ctx);

    expect(ctx.stores.sessionStore.sendTargetSessionId).toBe('s-saved');
    expect(ctx.stores.sessionStore.selectedSessionId).toBe('s-saved');
    expect(ctx.bridge.getState()).toMatchObject({ sessionId: 's-saved' });
  });

  it('is none once a replay read nothing, its done included', () => {
    const ctx = restoring();

    dispatch({ type: 'sessionCleared', sessionId: 's-saved' }, ctx);
    dispatch({ type: 'sessionCleared' }, ctx);
    dispatch({ type: 'errorReplay', content: { message: "This conversation's file could not be found." } }, ctx);
    dispatch({ type: 'done', data: { type: 'result', session_id: 's-saved', is_done: true } }, ctx);

    expect(ctx.stores.sessionStore.sendTargetSessionId).toBeNull();
  });

  it('is none once core says it opened nothing, the saved conversation kept for the next restore', () => {
    const ctx = restoring();

    dispatch({ type: 'sessionCleared' }, ctx);

    expect(ctx.stores.sessionStore.sendTargetSessionId).toBeNull();
    expect(ctx.bridge.getState()).toMatchObject({ sessionId: 's-saved' });
  });
});

/** The persisted id is what a reload or restart asks the host to replay, and pi writes no file before the first prompt. */
describe('sessionStarted persists only a stored conversation', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('shows a new, unwritten conversation without persisting its id', () => {
    const ctx = context();

    dispatch({ type: 'sessionStarted', sessionId: 'fresh-1', stored: false }, ctx);

    expect(ctx.stores.sessionStore.currentSessionId).toBe('fresh-1');
    expect(ctx.stores.sessionStore.selectedSessionId).toBe('fresh-1');
    expect(ctx.bridge.getState<{ sessionId?: string }>()?.sessionId).toBeUndefined();
  });

  it('persists the same conversation once the host reports its file written', () => {
    const ctx = context();
    dispatch({ type: 'sessionStarted', sessionId: 'fresh-1', stored: false }, ctx);

    dispatch({ type: 'sessionStarted', sessionId: 'fresh-1', stored: true }, ctx);

    expect(ctx.bridge.getState<{ sessionId?: string }>()?.sessionId).toBe('fresh-1');
  });

  it('drops a persisted id and its name when an unwritten conversation replaces it', () => {
    const ctx = context();
    ctx.bridge.setState({ sessionId: 's-old', sessionName: 'Refactor', workspaceFolderKey: '/ws' });

    dispatch({ type: 'sessionStarted', sessionId: 'fresh-2', stored: false }, ctx);

    expect(ctx.bridge.getState()).toEqual({ sessionId: undefined, sessionName: undefined, workspaceFolderKey: '/ws' });
  });

  it('keeps the name of the stored conversation it already persisted', () => {
    const ctx = context();
    ctx.bridge.setState({ sessionId: 's-1', sessionName: 'Refactor' });

    dispatch({ type: 'sessionStarted', sessionId: 's-1', stored: true }, ctx);

    expect(ctx.bridge.getState()).toEqual({ sessionId: 's-1', sessionName: 'Refactor' });
  });
});

/** A state as core publishes it: parked exactly while a prompt is pending, here one of the chat's own. */
function stateChanged(state: 'idle' | 'running' | 'requires_action', sessionId = 's-1'): ExtensionToWebviewMessage {
  const pendingPrompts = state === 'requires_action' ? [{ id: 'p-1', owner: { kind: 'main' as const } }] : [];
  return { type: 'sessionStateChanged', state, sessionId, pendingPrompts };
}

describe('the webview reading sessionStateChanged', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it.each([
    ['idle', false],
    ['running', false],
    ['requires_action', true],
  ] as const)('writes %s into the session store unchanged', (state, awaiting) => {
    const ctx = context();

    dispatch(stateChanged(state), ctx);

    expect(ctx.stores.sessionStore.sessionState).toBe(state);
    expect(ctx.stores.sessionStore.isAwaitingUserAction).toBe(awaiting);
  });

  it('drops a question core closed without an answer, such as an aborted agent\'s, and keeps the next one', () => {
    const ctx = context();
    const question = (toolUseId: string) => ({ toolUseId, questions: [{ question: 'Which?', header: 'Q', multiSelect: false, options: [{ label: 'A', description: '' }, { label: 'B', description: '' }] }] });
    ctx.stores.questionStore.setQuestion(question('q-1'));
    ctx.stores.questionStore.setQuestion(question('q-2'));

    dispatch({ type: 'sessionStateChanged', state: 'requires_action', sessionId: 's-1', pendingPrompts: [{ id: 'q-2', owner: { kind: 'main' } }] }, ctx);

    expect(ctx.stores.questionStore.pendingQuestions.map((pending) => pending.toolUseId)).toEqual(['q-2']);
  });

  it('closes a plan approval core no longer holds, and keeps one it still lists', () => {
    const ctx = context();
    ctx.stores.permissionStore.setPendingPlanApproval({ toolUseId: 'p-1', planContent: 'Plan' });

    dispatch(stateChanged('requires_action'), ctx);
    expect(ctx.stores.permissionStore.pendingPlanApproval?.toolUseId).toBe('p-1');

    dispatch(stateChanged('running'), ctx);
    expect(ctx.stores.permissionStore.pendingPlanApproval).toBeNull();
    expect(ctx.stores.permissionStore.isPlanOverlayVisible).toBe(false);
  });

  it('replays a full parked-and-resumed turn onto the store in order', () => {
    const ctx = context();
    const seen: string[] = [];

    for (const state of ['running', 'requires_action', 'running', 'requires_action', 'running', 'idle'] as const) {
      dispatch(stateChanged(state), ctx);
      seen.push(ctx.stores.sessionStore.sessionState);
    }

    expect(seen).toEqual(['running', 'requires_action', 'running', 'requires_action', 'running', 'idle']);
  });

  it('leaves no parked state behind when idle follows requires_action directly', () => {
    const ctx = context();

    dispatch(stateChanged('requires_action'), ctx);
    dispatch(stateChanged('idle'), ctx);

    expect(ctx.stores.sessionStore.isAwaitingUserAction).toBe(false);
  });

  it("holds the main chat's wind-down while core publishes one, and drops it with the state that carries none", () => {
    const ctx = context();
    const shown = { phase: 'settle' as const, events: ['agent_settled'], extensions: ['C:\\x\\held.js'] };

    dispatch({ type: 'sessionStateChanged', state: 'idle', sessionId: 's-1', pendingPrompts: [], windDown: shown }, ctx);
    expect(ctx.stores.sessionStore.windDown).toEqual(shown);

    dispatch(stateChanged('idle'), ctx);
    expect(ctx.stores.sessionStore.windDown).toBeNull();
  });

  it('does not filter on the session id, which can arrive after the first running', () => {
    const ctx = context();
    ctx.stores.sessionStore.setCurrentSession('s-old');

    dispatch(stateChanged('requires_action', 's-new'), ctx);

    expect(ctx.stores.sessionStore.isAwaitingUserAction).toBe(true);
  });
});

/**
 * The seven sequences the extension publisher can produce, copied from the emitted-sequences contract.
 * Each row lands the webview on `idle` with nothing parked, which is what a stuck indicator would break.
 * Two rows are the ones a naive store gets wrong: a cancel jumps from `requires_action` straight to
 * `idle`, and a dialog opened outside a turn starts at `requires_action` with no `running` at all.
 */
const PUBLISHED_SEQUENCES = [
  ['clean turn, no prompts', ['running', 'idle']],
  ['one prompt answered mid turn', ['running', 'requires_action', 'running', 'idle']],
  ['permission dialog then a team agent elicitation', ['running', 'requires_action', 'running', 'requires_action', 'running', 'idle']],
  ['two prompts open at once, answered one at a time', ['running', 'requires_action', 'requires_action', 'requires_action', 'running', 'idle']],
  ['a ctx.ui dialog withdrawn by its abort signal', ['running', 'requires_action', 'running', 'idle']],
  ['turn cancelled with a permission dialog open', ['running', 'requires_action', 'idle']],
  ['a dialog opened with no turn in flight', ['requires_action', 'idle']],
] as const;

describe('the team members waiting on the user', () => {
  beforeEach(() => setActivePinia(createPinia()));

  const member = (teamId: string, agentId: string) => ({ kind: 'team' as const, teamId, agentId, teamTitle: 'Lockout', agentName: agentId });

  it('are the team owners the published state names, and only while it names them', () => {
    const ctx = context();
    const waiting = () => ctx.stores.sessionStore.teamAgentsAwaitingUser;

    dispatch({
      type: 'sessionStateChanged',
      state: 'requires_action',
      sessionId: 's-1',
      pendingPrompts: [
        { id: 't1', owner: member('team-1', 'a1') },
        { id: 'q1', owner: member('team-1', 'a1') },
        { id: 't2', owner: { kind: 'subagent', agentId: 'sub-1' } },
        { id: 't3', owner: member('team-2', 'a2') },
        { id: 't4', owner: { kind: 'main' } },
      ],
    }, ctx);
    expect([...waiting()].map(([team, agents]) => [team, [...agents]])).toEqual([['team-1', ['a1']], ['team-2', ['a2']]]);

    dispatch({ type: 'sessionStateChanged', state: 'requires_action', sessionId: 's-1', pendingPrompts: [{ id: 't3', owner: member('team-2', 'a2') }] }, ctx);
    expect(waiting().has('team-1')).toBe(false);

    dispatch(stateChanged('running'), ctx);
    expect(waiting().size).toBe(0);
  });
});

describe('every sequence the extension publisher can produce', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it.each(PUBLISHED_SEQUENCES)('%s replays onto the store in order', (_name, sequence) => {
    const ctx = context();
    const seen: string[] = [];

    for (const state of sequence) {
      dispatch(stateChanged(state), ctx);
      seen.push(ctx.stores.sessionStore.sessionState);
    }

    expect(seen).toEqual([...sequence]);
  });

  it.each(PUBLISHED_SEQUENCES)('%s ends idle with nothing parked', (_name, sequence) => {
    const ctx = context();

    for (const state of sequence) {
      dispatch(stateChanged(state), ctx);
    }

    expect(ctx.stores.sessionStore.sessionState).toBe('idle');
    expect(ctx.stores.sessionStore.isAwaitingUserAction).toBe(false);
  });

  it('parks on the very first message when a dialog opens on a fresh panel', () => {
    // A dialog opened outside a turn publishes before any sessionStarted, so the store cannot wait for one.
    const ctx = context();

    expect(ctx.stores.sessionStore.sessionState).toBe('idle');

    dispatch(stateChanged('requires_action'), ctx);

    expect(ctx.stores.sessionStore.isAwaitingUserAction).toBe(true);
  });

  it('stays up when a turn settles under an open dialog and no message arrives', () => {
    // The publisher suppresses the repeat, so the parked state has to survive the silence at turn end.
    const ctx = context();

    dispatch(stateChanged('running'), ctx);
    dispatch(stateChanged('requires_action'), ctx);
    dispatch({ type: 'processing', isProcessing: false }, ctx);

    expect(ctx.stores.sessionStore.isAwaitingUserAction).toBe(true);
    expect(ctx.stores.uiStore.isProcessing).toBe(false);
  });
});

const FOLDERS: WorkspaceFolderInfo[] = [
  { key: 'c:\\work\\client\\app', name: 'app', label: 'app (client)', path: 'C:\\work\\client\\app' },
  { key: 'c:\\work\\server\\app', name: 'app', label: 'app (server)', path: 'C:\\work\\server\\app' },
];
const [CLIENT, SERVER] = FOLDERS as [WorkspaceFolderInfo, WorkspaceFolderInfo];

function folderUpdate(panelFolderKey: string, switched?: boolean): ExtensionToWebviewMessage {
  return {
    type: 'workspaceFolderUpdate',
    folders: FOLDERS,
    panelFolderKey,
    defaultFolderKey: CLIENT.key,
    ...(switched !== undefined && { switched }),
  };
}

/** A panel that has a conversation on screen and a persisted session, as a folder switch finds it. */
function contextWithConversation(): HandlerContext {
  const ctx = context();
  const { sessionStore, streamingStore } = ctx.stores;
  streamingStore.addUserMessage('the conversation on screen');
  sessionStore.setCurrentSession('s-1');
  sessionStore.setSelectedSession('s-1', 'Refactor');
  ctx.bridge.setState({ sessionId: 's-1', sessionName: 'Refactor', workspaceFolderKey: CLIENT.key });
  return ctx;
}

describe('workspaceFolderUpdate', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('switched: clears the conversation, forgets the session, keeps the new folder and names it in a toast', () => {
    const ctx = contextWithConversation();
    const { sessionStore, streamingStore, settingsStore } = ctx.stores;

    dispatch(folderUpdate(SERVER.key, true), ctx);

    expect(streamingStore.messages).toEqual([]);
    expect(sessionStore.currentSessionId).toBeNull();
    expect(sessionStore.selectedSessionId).toBeNull();
    expect(settingsStore.panelWorkspaceFolderKey).toBe(SERVER.key);
    expect(ctx.bridge.getState()).toEqual({ sessionId: undefined, sessionName: undefined, workspaceFolderKey: SERVER.key });
    expect(toastMock.success).toHaveBeenCalledTimes(1);
    expect(toastMock.success).toHaveBeenCalledWith(i18n.global.t('toast.workspaceFolderSwitched', { folder: 'app (server)' }));
    // vue-i18n returns the bare key for a missing entry, which the equality above would also accept.
    expect(toastMock.success.mock.calls[0]?.[0]).toContain('app (server)');
  });

  it('without switched: leaves the conversation alone and shows no toast', () => {
    // A cancelled modal re-posts the current folder without `switched`; the conversation must survive it.
    const ctx = contextWithConversation();
    const { sessionStore, streamingStore, settingsStore } = ctx.stores;

    dispatch(folderUpdate(CLIENT.key), ctx);

    expect(streamingStore.messages).toHaveLength(1);
    expect(sessionStore.selectedSessionId).toBe('s-1');
    expect(settingsStore.panelWorkspaceFolderKey).toBe(CLIENT.key);
    expect(ctx.bridge.getState()).toEqual({ sessionId: 's-1', sessionName: 'Refactor', workspaceFolderKey: CLIENT.key });
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it('switched: false behaves like an absent flag', () => {
    const ctx = contextWithConversation();

    dispatch(folderUpdate(CLIENT.key, false), ctx);

    expect(ctx.stores.streamingStore.messages).toHaveLength(1);
    expect(toastMock.success).not.toHaveBeenCalled();
  });

  it('starts with no folders and not multi-root, so nothing folder-related renders before the first payload', () => {
    const store = useSettingsStore();
    expect(store.workspaceFolders).toEqual([]);
    expect(store.isMultiRoot).toBe(false);
  });

  it('stores the folders, the panel key and the default key', () => {
    const ctx = context();

    dispatch({ type: 'workspaceFolderUpdate', folders: FOLDERS, panelFolderKey: SERVER.key, defaultFolderKey: CLIENT.key }, ctx);

    const store = ctx.stores.settingsStore;
    expect(store.workspaceFolders).toEqual(FOLDERS);
    expect(store.panelWorkspaceFolderKey).toBe(SERVER.key);
    expect(store.defaultWorkspaceFolderKey).toBe(CLIENT.key);
    expect(store.isMultiRoot).toBe(true);
  });

  it('is not multi-root with one folder, which is also what a no-folder window sends', () => {
    const ctx = context();

    dispatch({ type: 'workspaceFolderUpdate', folders: [CLIENT], panelFolderKey: CLIENT.key, defaultFolderKey: CLIENT.key }, ctx);

    expect(ctx.stores.settingsStore.isMultiRoot).toBe(false);
  });

  it('persists a changed panel key into webview state without dropping the saved session', () => {
    const ctx = contextWithConversation();

    dispatch(folderUpdate(SERVER.key), ctx);

    expect(ctx.bridge.getState()).toEqual({ sessionId: 's-1', sessionName: 'Refactor', workspaceFolderKey: SERVER.key });
  });

  // The extension answers every setPanelWorkspaceFolder with one of these, including a cancel and a failure.
  it.each([
    ['a confirmed switch', true],
    ['a cancel or a failure', undefined],
  ])('ends a pending switch on %s', (_name, switched) => {
    const ctx = contextWithConversation();
    const { settingsStore } = ctx.stores;
    settingsStore.setWorkspaceFolders(FOLDERS, CLIENT.key, CLIENT.key);
    settingsStore.requestPanelWorkspaceFolder(SERVER.key);
    expect(settingsStore.workspaceFolderSwitchPending).toBe(true);

    dispatch(folderUpdate(switched ? SERVER.key : CLIENT.key, switched), ctx);

    expect(settingsStore.workspaceFolderSwitchPending).toBe(false);
  });
});

describe('workspaceFolderUpdate drops the previous folder Compass data', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  /** A Compass graph panel open on the client folder, with every folder-bound field populated. */
  function contextWithCompass(): HandlerContext {
    const ctx = contextWithConversation();
    const { compassStore } = ctx.stores;
    compassStore.updateStatus({ state: 'ready' } as never);
    compassStore.setGraphData({ nodes: [{ file_path: 'C:/work/client/app/main.ts' }], edges: [], communities: [] } as never);
    compassStore.setSearchResults([{ qualified_name: 'client.main' }] as never);
    compassStore.searchQuery = 'main';
    compassStore.graphCommunityFilter = 3;
    compassStore.setBlastRadius({ changedFiles: [] } as never);
    compassStore.setValidationResult({ issues: [] } as never);
    compassStore.buildProgress = { current: 1, total: 2, phase: 'parse' };
    compassStore.setActivePanel('graph');
    compassStore.setEdgeKindVisible('CALLS', false);
    return ctx;
  }

  it('switched: clears the graph, search, blast radius, validation, progress and status, and closes the view', () => {
    const ctx = contextWithCompass();
    const { compassStore } = ctx.stores;

    dispatch(folderUpdate(SERVER.key, true), ctx);

    expect(compassStore.graphData).toBeNull();
    expect(compassStore.searchResults).toEqual([]);
    expect(compassStore.searchQuery).toBe('');
    expect(compassStore.graphCommunityFilter).toBeNull();
    expect(compassStore.blastRadius).toBeNull();
    expect(compassStore.validationResult).toBeNull();
    expect(compassStore.buildProgress).toBeNull();
    expect(compassStore.status).toBeNull();
    expect(compassStore.activePanel).toBeNull();
    // A view preference, not folder data.
    expect(compassStore.visibleEdgeKinds.has('CALLS')).toBe(false);
  });

  it('without switched: keeps the Compass data', () => {
    const ctx = contextWithCompass();

    dispatch(folderUpdate(CLIENT.key), ctx);

    expect(ctx.stores.compassStore.graphData).not.toBeNull();
    expect(ctx.stores.compassStore.activePanel).toBe('graph');
  });
});

describe('workspaceFolderUpdate reloads the Memory panel for the new folder', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  const OLD_MEMORY = { id: 'm-old', tier: 'project', kind: 'fact', scope: 'project', content: 'old folder fact', sessionId: null, workspace: '/old', createdAt: 1, updatedAt: 1, tags: [] } as never;

  it('switched with the Memory panel open: drops the previous folder memories and profile and re-requests both', () => {
    const ctx = contextWithConversation();
    const { memoryStore, uiStore } = ctx.stores;
    memoryStore.setMemories([OLD_MEMORY], true, { createdAt: 1, id: 'm-old' });
    memoryStore.setProfile({ static: 'old project', dynamic: '' }, { static: 'global', dynamic: '' });
    memoryStore.setKindFilter('fact');
    uiStore.openMemoryPanel();

    dispatch(folderUpdate(SERVER.key, true), ctx);

    expect(memoryStore.memories).toEqual([]);
    expect(memoryStore.observationCursor).toBeNull();
    expect(memoryStore.profile.project.static).toBe('');
    expect(memoryStore.kindFilter).toBe('fact');
    expect(ctx.bridge.postMessage).toHaveBeenCalledWith({ type: 'requestMemories' });
    expect(ctx.bridge.postMessage).toHaveBeenCalledWith({ type: 'getProfile' });
  });

  it('switched with the Memory panel closed: clears without requesting, since opening the panel requests', () => {
    const ctx = contextWithConversation();
    ctx.stores.memoryStore.setMemories([OLD_MEMORY]);

    dispatch(folderUpdate(SERVER.key, true), ctx);

    expect(ctx.stores.memoryStore.memories).toEqual([]);
    expect(ctx.bridge.postMessage).not.toHaveBeenCalledWith({ type: 'requestMemories' });
  });

  it('without switched: keeps the loaded memories and requests nothing', () => {
    const ctx = contextWithConversation();
    ctx.stores.memoryStore.setMemories([OLD_MEMORY]);
    ctx.stores.uiStore.openMemoryPanel();

    dispatch(folderUpdate(CLIENT.key), ctx);

    expect(ctx.stores.memoryStore.memories).toHaveLength(1);
    expect(ctx.bridge.postMessage).not.toHaveBeenCalledWith({ type: 'requestMemories' });
  });
});

describe('conversationCleared', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.clearAllMocks();
  });

  it('clears the conversation and the persisted session, keeps the folder key, and toasts its own message', () => {
    const ctx = contextWithConversation();
    const { sessionStore, streamingStore } = ctx.stores;

    dispatch({ type: 'conversationCleared' }, ctx);

    expect(streamingStore.messages).toEqual([]);
    expect(sessionStore.selectedSessionId).toBeNull();
    expect(ctx.bridge.getState()).toEqual({ sessionId: undefined, sessionName: undefined, workspaceFolderKey: CLIENT.key });
    expect(toastMock.success).toHaveBeenCalledWith(i18n.global.t('toast.conversationCleared'));
  });
});

describe('ready', () => {
  const api = (globalThis as unknown as {
    acquireVsCodeApi: () => { postMessage: (m: unknown) => void; getState: () => unknown; setState: (next: unknown) => void };
  }).acquireVsCodeApi();
  const unmounts: (() => void)[] = [];

  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => {
    while (unmounts.length) unmounts.pop()?.();
    vi.restoreAllMocks();
  });

  const TOKEN = '6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f';
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  /** Mounts the handler over a webview whose persisted state starts as `savedState`, as the host keeps it. */
  function mountHandler(savedState: unknown): { posted: unknown[]; state: () => unknown } {
    const posted: unknown[] = [];
    let state = savedState;
    vi.spyOn(api, 'getState').mockImplementation(() => state);
    vi.spyOn(api, 'setState').mockImplementation((next: unknown) => { state = next; });
    vi.spyOn(api, 'postMessage').mockImplementation((m: unknown) => void posted.push(m));
    const Host = defineComponent({
      setup() {
        useMessageHandler({ chatInputRef: ref(null), followTranscript: () => {} });
        return () => null;
      },
    });
    const wrapper = mount(Host, { global: { plugins: [i18n] } });
    unmounts.push(() => wrapper.unmount());
    return { posted, state: () => state };
  }

  const readyOf = (posted: unknown[]): Record<string, unknown> => posted.find((m) => (m as { type: string }).type === 'ready') as Record<string, unknown>;

  it('carries the persisted folder key and panel token so a restored panel returns to its folder', () => {
    const { posted, state } = mountHandler({ sessionId: 's-1', workspaceFolderKey: SERVER.key, panelToken: TOKEN });

    expect(readyOf(posted)).toEqual({ type: 'ready', panelToken: TOKEN, savedSessionId: 's-1', savedWorkspaceFolderKey: SERVER.key });
    expect(state()).toEqual({ sessionId: 's-1', workspaceFolderKey: SERVER.key, panelToken: TOKEN });
  });

  it('makes a panel token once, persists it beside the existing state, and sends the same one on the next ready', () => {
    const first = mountHandler({ workspaceFolderKey: SERVER.key });
    const token = readyOf(first.posted).panelToken;
    expect(token).toMatch(UUID);
    expect(first.state()).toEqual({ workspaceFolderKey: SERVER.key, panelToken: token });

    // A window reload remounts the webview over the state the host kept.
    const second = mountHandler(first.state());
    expect(readyOf(second.posted)).toEqual({ type: 'ready', panelToken: token, savedWorkspaceFolderKey: SERVER.key });
  });

  it('replaces a persisted token that is not a well-formed one, which the host would read as no identity', () => {
    const { posted } = mountHandler({ panelToken: 'not-a-token' });

    expect(readyOf(posted).panelToken).toMatch(UUID);
    expect(readyOf(posted).panelToken).not.toBe('not-a-token');
  });

  it('with nothing persisted sends only a fresh token', () => {
    const { posted } = mountHandler(undefined);

    expect(Object.keys(readyOf(posted)).sort()).toEqual(['panelToken', 'type']);
  });
});

describe('the persisted panel token', () => {
  beforeEach(() => setActivePinia(createPinia()));

  const TOKEN = '6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f';

  it.each([
    ['sessionStarted', { type: 'sessionStarted', sessionId: 's-2', stored: true }],
    ['sessionStarted of an unstored conversation', { type: 'sessionStarted', sessionId: 's-2', stored: false }],
    ['resumeAccepted', { type: 'resumeAccepted', sessionId: 's-2' }],
    ['sessionCleared', { type: 'sessionCleared' }],
    ['conversationCleared', { type: 'conversationCleared' }],
    ['a folder switch', folderUpdate(SERVER.key, true)],
  ] as const)('survives %s, which rewrites the state', (_name, msg) => {
    const ctx = context();
    ctx.bridge.setState({ sessionId: 's-1', panelToken: TOKEN });

    dispatch(msg as unknown as ExtensionToWebviewMessage, ctx);

    expect(ctx.bridge.getState<{ panelToken?: string }>()?.panelToken).toBe(TOKEN);
  });
});

/** Only another session's transcript forces the follow; the user's own submit re-engages it in App.vue. */
describe('which host messages make the transcript follow again', () => {
  beforeEach(() => setActivePinia(createPinia()));

  function handle(msg: ExtensionToWebviewMessage): unknown {
    const handler = buildRegistry()[msg.type] as
      | ((m: ExtensionToWebviewMessage, c: HandlerContext) => unknown)
      | undefined;
    if (!handler) throw new Error(`no handler registered for ${msg.type}`);
    return handler(msg, context());
  }

  it.each([
    ['a pending first prompt', { type: 'sessionCleared', pendingMessage: { content: 'hi', correlationId: 'c-1' } } as const],
    ['a replay', { type: 'sessionCleared' } as const],
  ])('sessionCleared forces it for %s', (_name, msg) => {
    expect(handle(msg)).toEqual({ forceScrollToBottom: true });
  });

  it.each([
    ['userMessage', { type: 'userMessage', content: 'injected', correlationId: 'c-2', promptIndex: 0, isInjected: true } as const],
    ['backgroundTaskResult', { type: 'backgroundTaskResult', taskId: 't-1', toolUseId: 'tool-1', result: 'done', summary: 'task' } as const],
  ])('%s leaves a reader who scrolled up where they are', (_name, msg) => {
    expect(handle(msg)).toBeUndefined();
  });
});

/** Core publishes the worktree state of the session that replaces the shown one; until it does, the webview shows none. */
describe('the worktree state when the conversation is replaced', () => {
  beforeEach(() => setActivePinia(createPinia()));

  const shown: WorktreeStateData = { phase: 'ready', place: 'worktree', canHandOff: true, branch: 'damocles/old-chat', projectName: 'acme' };

  function contextWithWorktree(): HandlerContext {
    const ctx = context();
    ctx.stores.settingsStore.hostCapabilities = { ...ctx.stores.settingsStore.hostCapabilities, worktrees: true };
    ctx.stores.uiStore.worktree = shown;
    return ctx;
  }

  it('drops the previous folder\'s state on a folder switch, which starts another session', () => {
    const ctx = contextWithWorktree();

    dispatch(folderUpdate(SERVER.key, true), ctx);

    expect(ctx.stores.uiStore.worktree).toBeNull();
  });

  it('keeps it when the folder update is not a switch', () => {
    const ctx = contextWithWorktree();

    dispatch(folderUpdate(CLIENT.key), ctx);

    expect(ctx.stores.uiStore.worktree).toEqual(shown);
  });

  it('drops the previous chat\'s state on resuming another, and keeps the stored place core sends before the replay', () => {
    const ctx = contextWithWorktree();
    const stored: WorktreeStateData = { phase: 'deleted', place: 'worktree', canHandOff: false };

    dispatch({ type: 'resumeAccepted', sessionId: 's-2' }, ctx);
    expect(ctx.stores.uiStore.worktree).toBeNull();
    dispatch({ type: 'worktreeState', ...stored }, ctx);
    dispatch({ type: 'sessionCleared' }, ctx);

    expect(ctx.stores.uiStore.worktree).toEqual(stored);
  });

  it('keeps it through a hand-off, which continues the conversation until the moved session publishes', () => {
    const ctx = contextWithWorktree();

    dispatch({ type: 'resumeAccepted', sessionId: 's-1', continued: true }, ctx);
    dispatch({ type: 'sessionCleared' }, ctx);

    expect(ctx.stores.uiStore.worktree).toEqual(shown);
    expect(ctx.stores.uiStore.placePending).toBe(false);
  });

  it('keeps it through a clear, whose new session works in the same place and publishes any change', () => {
    const ctx = contextWithWorktree();

    dispatch({ type: 'conversationCleared' }, ctx);

    expect(ctx.stores.uiStore.worktree).toEqual(shown);
  });
});
