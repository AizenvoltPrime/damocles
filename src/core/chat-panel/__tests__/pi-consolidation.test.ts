import { describe, it, expect, vi, beforeEach } from 'vitest';

/** Capture the options PiSession is constructed with, so we can drive its onSessionIdChange callback. */
let capturedOptions: { cwd?: string; onSessionIdChange?: (id: string | null) => void } | null = null;

vi.mock('../../pi-session/pi-session', () => ({
  PiSession: class {
    constructor(options: { cwd?: string; onSessionIdChange?: (id: string | null) => void }) {
      capturedOptions = options;
    }
  },
}));
vi.mock('../../logger', () => ({ log: vi.fn() }));

import { SessionManager, type SessionManagerConfig } from '../session-manager';
import { createFakePlatform } from '../../../__mocks__/fake-platform';

const ensureInitialized = vi.fn(async () => undefined);
const migrateSessionId = vi.fn();
const consolidateSession = vi.fn(async () => undefined);
const memoryService = { isEnabled: true, ensureInitialized, migrateSessionId, consolidateSession };

const setupWatcher = vi.fn(async () => undefined);
const addOrUpdate = vi.fn(async () => undefined);
const postMessage = vi.fn();

const REPO = { key: '/repo', fsPath: '/repo', name: 'repo', label: 'repo', projectScope: true };

function makeManager(): SessionManager {
  const config = {
    getMcpConfigLoaded: () => true,
    getEnabledMcpServers: () => ({ userUnion: {}, userVisible: [], folder: {} }),
    getConfiguredModelForPanel: () => 'claude-opus-4-8',
    getPreferOpenAIApiKey: () => false,
    resolveThinkingForPanel: () => ({ thinkingDisabled: false, effort: null }),
    postMessage,
    sessionIdChanged: vi.fn(),
    conversationCleared: vi.fn(),
    setupSessionWatcher: setupWatcher,
    addOrUpdateSession: addOrUpdate,
    getMemoryService: () => memoryService,
    getCompassService: () => null,
    getBrowserService: () => null,
    getRawBrowserService: () => ({}),
    platform: createFakePlatform(),
  } as unknown as SessionManagerConfig;
  return new SessionManager(config);
}

describe('SessionManager pi consolidation-on-switch (US-006b)', () => {
  beforeEach(() => {
    capturedOptions = null;
    ensureInitialized.mockClear();
    migrateSessionId.mockClear();
    consolidateSession.mockClear();
    setupWatcher.mockClear();
    addOrUpdate.mockClear();
    postMessage.mockClear();
  });

  it('migrates + consolidates memory when the pi session id changes', async () => {
    const manager = makeManager();
    await manager.createSessionForPanel({} as never, { getPermissionMode: () => 'default', turnPermissionMode: () => 'default' } as never, 'panel-1', REPO);

    expect(capturedOptions?.onSessionIdChange).toBeTypeOf('function');
    capturedOptions!.onSessionIdChange!('pi-session-42');
    await Promise.resolve();
    await Promise.resolve();

    expect(postMessage).toHaveBeenCalledWith(expect.anything(), { type: 'sessionStarted', sessionId: 'pi-session-42' });
    expect(migrateSessionId).toHaveBeenCalledWith('panel-1', 'pi-session-42');
    expect(consolidateSession).toHaveBeenCalledWith('pi-session-42');
  });

  it('runs the session in the raw folder fsPath, the workspace its memory candidates are filed under', async () => {
    const manager = makeManager();
    const folder = { key: String.raw`c:\repos\app`, fsPath: String.raw`C:\Repos\App`, name: 'App', label: 'App', projectScope: true };
    await manager.createSessionForPanel({} as never, { getPermissionMode: () => 'default', turnPermissionMode: () => 'default' } as never, 'panel-1', folder);

    expect(capturedOptions?.cwd).toBe(folder.fsPath);
  });

  it('does not consolidate when the session id is null', async () => {
    const manager = makeManager();
    await manager.createSessionForPanel({} as never, { getPermissionMode: () => 'default', turnPermissionMode: () => 'default' } as never, 'panel-1', REPO);

    capturedOptions!.onSessionIdChange!(null);
    await Promise.resolve();

    expect(consolidateSession).not.toHaveBeenCalled();
  });
});
