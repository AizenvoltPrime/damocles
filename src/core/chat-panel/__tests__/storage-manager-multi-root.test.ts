import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createFakePlatform, type FakePlatform } from '../../../__mocks__/fake-platform';
import type { StoredSession } from '../../../shared/types/session';
import type { FolderTarget } from '../../workspace-folders/folder-registry';
import type { HostInstance } from '../types';
import type { SessionMetaIndex } from '../../pi-session/session-store';

const H = vi.hoisted(() => ({
  /** Session metadata per folder fsPath, as the folder's session dir holds it. */
  store: new Map<string, StoredSession[]>(),
  tmpRoot: '',
}));

vi.mock('../../logger', () => ({ log: vi.fn() }));

vi.mock('../../pi-session/session-store', async () => {
  const nodePath = await import('path');
  const nodeFs = await import('fs');
  const sessionDir = (cwd: string) => nodePath.join(H.tmpRoot, 'sessions', cwd.replace(/[\\/:]/g, '-'));
  const idFromFile = (file: string) => {
    const base = nodePath.basename(file).replace(/\.jsonl$/, '');
    return base.slice(base.indexOf('_') + 1);
  };
  const fileOf = (cwd: string, id: string) => nodePath.join(sessionDir(cwd), `0_${id}.jsonl`);
  const findByFile = (file: string) => {
    for (const [cwd, sessions] of H.store) {
      const hit = sessions.find((s) => fileOf(cwd, s.id) === file);
      if (hit) return hit;
    }
    return null;
  };
  return {
    piSessionDir: sessionDir,
    ensurePiSessionDir: vi.fn((cwd: string) => {
      const dir = sessionDir(cwd);
      nodeFs.mkdirSync(dir, { recursive: true });
      return dir;
    }),
    listPiSessions: vi.fn(async (_index: unknown, cwd: string, _onParsed: (rows: StoredSession[]) => void) => ({
      sessions: [...(H.store.get(cwd) ?? [])].sort((a, b) => b.timestamp - a.timestamp),
      parsed: Promise.resolve(true),
    })),
    getPiSessionMetadata: vi.fn(async (_index: unknown, cwd: string, id: string) => H.store.get(cwd)?.find((s) => s.id === id) ?? null),
    getPiSessionMetadataByFile: vi.fn(async (_index: unknown, file: string) => findByFile(file)),
    currentCachedRow: vi.fn(async (_index: unknown, _file: string): Promise<StoredSession | null | undefined> => undefined),
    readLiveSessionMetadata: vi.fn(() => undefined),
    forgetSessionMetadata: vi.fn(),
    piSessionIdFromFile: idFromFile,
    extractPiPromptHistory: vi.fn(async (_index: unknown, _cwds: readonly string[], _sessions: StoredSession[]) => ['newest prompt']),
    resolvePiSessionFile: vi.fn(async (cwd: string, id: string) =>
      H.store.get(cwd)?.some((s) => s.id === id) ? fileOf(cwd, id) : null),
    fileOf,
  };
});

// The folders here are names no test creates; a test makes one missing.
vi.mock('../../pi-session/folder-presence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../pi-session/folder-presence')>()),
  folderPresent: vi.fn(async () => true),
}));

vi.mock('../../pi-session/checkpoints', async () => {
  const nodePath = await import('path');
  return {
    pruneOrphanCheckpointRepos: vi.fn(async () => undefined),
    getCheckpointsBaseDir: () => nodePath.join(H.tmpRoot, 'flat-checkpoints'),
    getWorkspaceCheckpointDir: (dir: string) => nodePath.join(H.tmpRoot, 'checkpoints', nodePath.basename(dir)),
  };
});

import { onListingChange, StorageManager, type StoredSessionsChange } from '../storage-manager';
import { recordsListedUnder, WorktreeRegistry, type WorktreeRecord } from '../../worktrees/registry';
import { worktreeFolderFor } from '../../worktrees/records';
import * as store from '../../pi-session/session-store';
import { log } from '../../logger';
import { pruneOrphanCheckpointRepos } from '../../pi-session/checkpoints';
import { folderPresent } from '../../pi-session/folder-presence';
import { installWorktreeProjectLookup } from '../../worktrees/personal-config';
import { folderKey } from '../../workspace-folders/folder-key';
import { designStateDirOf } from '../../design/design-paths';
import { updateDesignLink } from '../../design/design-state';

H.tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-storage-multi-root-'));
afterAll(() => fs.rmSync(H.tmpRoot, { recursive: true, force: true }));

const fileOf = (store as unknown as { fileOf: (cwd: string, id: string) => string }).fileOf;

const folder = (fsPath: string, label = path.basename(fsPath)): FolderTarget =>
  ({ key: fsPath.toLowerCase(), fsPath, name: path.basename(fsPath), label, projectScope: true });
const A = folder('/work/alpha');
const B = folder('/work/beta', 'beta (server)');

const session = (id: string, timestamp: number, extra: Partial<StoredSession> = {}): StoredSession =>
  ({ id, timestamp, preview: `preview ${id}`, ...extra });

type Posted = { host: unknown; message: { type: string; sessions?: StoredSession[] } };

function harness(initial: FolderTarget[], multiRoot = initial.length >= 2) {
  let folders = initial;
  const posted: Posted[] = [];
  const panels = new Map<string, HostInstance>([
    ['p1', { host: { id: 'h1' } } as unknown as HostInstance],
    ['p2', { host: { id: 'h2' } } as unknown as HostInstance],
  ]);
  const manager = new StorageManager({
    folders: () => folders,
    isMultiRoot: () => multiRoot,
    postMessage: (host, message) => posted.push({ host, message }),
    getPanels: () => panels,
    liveSession: () => undefined,
    fileWatchers: platform.fileWatchers,
    metaIndex: { close: async () => undefined } as unknown as SessionMetaIndex,
  });
  const lastList = (hostId: string) =>
    [...posted].reverse().find((p) => (p.host as { id: string }).id === hostId && p.message.type === 'storedSessions')?.message.sessions;
  return {
    manager,
    posted,
    lastList,
    setFolders: (next: FolderTarget[], nextMultiRoot = next.length >= 2) => { folders = next; multiRoot = nextMultiRoot; },
  };
}

let platform: FakePlatform = createFakePlatform();

beforeEach(() => {
  H.store.clear();
  platform = createFakePlatform();
  vi.clearAllMocks();
});

describe('StorageManager: one history over every open folder', () => {
  it('merges both folders newest first and labels each session with its folder', async () => {
    H.store.set(A.fsPath, [session('a-old', 100), session('a-new', 400)]);
    H.store.set(B.fsPath, [session('b-mid', 300), session('b-old', 50)]);
    const { manager } = harness([A, B]);

    const { sessions } = await manager.getStoredSessions();

    expect(sessions.map((s) => s.id)).toEqual(['a-new', 'b-mid', 'a-old', 'b-old']);
    expect(sessions.find((s) => s.id === 'b-mid')!.workspaceFolder).toEqual({ key: B.key, label: 'beta (server)' });
    expect(sessions.find((s) => s.id === 'a-new')!.workspaceFolder).toEqual({ key: A.key, label: 'alpha' });
  });

  it('never stamps the objects the session store hands out', async () => {
    const cached = session('a-1', 1);
    H.store.set(A.fsPath, [cached]);
    const { manager } = harness([A, B]);

    await manager.getStoredSessions();

    expect(cached.workspaceFolder).toBeUndefined();
  });

  it('keeps a single-folder list in the store order, reading only that folder', async () => {
    H.store.set(A.fsPath, [session('a-1', 100), session('a-2', 200), session('a-3', 150)]);
    const { manager } = harness([A]);

    const { sessions } = await manager.getStoredSessions();

    expect(sessions.map((s) => s.id)).toEqual(['a-2', 'a-3', 'a-1']);
    expect(vi.mocked(store.listPiSessions).mock.calls.map(([, cwd]) => cwd)).toEqual([A.fsPath]);
  });

  it('search matches the folder label with two or more folders open', async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    H.store.set(B.fsPath, [session('b-1', 200), session('b-2', 150, { tag: 'urgent' })]);
    const { manager } = harness([A, B]);

    expect((await manager.searchSessions('SERVER')).sessions.map((s) => s.id)).toEqual(['b-1', 'b-2']);
    expect((await manager.searchSessions('urgent')).sessions.map((s) => s.id)).toEqual(['b-2']);
    expect((await manager.searchSessions('preview a-1')).sessions.map((s) => s.id)).toEqual(['a-1']);
  });

  it('search ignores the folder name with one folder open, where no label is shown', async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    const { manager } = harness([A]);

    expect((await manager.searchSessions('alpha')).sessions).toEqual([]);
  });

  it('extracts prompt history from every folder in one newest-first pass', async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    H.store.set(B.fsPath, [session('b-1', 200)]);
    const { manager } = harness([A, B]);

    const { history } = await manager.getPromptHistory(0);

    expect(history).toEqual(['newest prompt']);
    const [, cwds, sessions] = vi.mocked(store.extractPiPromptHistory).mock.calls[0]!;
    expect(cwds).toEqual([A.fsPath, B.fsPath]);
    expect(sessions.map((s) => s.id)).toEqual(['b-1', 'a-1']);
  });

  it('prunes orphan checkpoint repos once per folder, not once per list rebuild', async () => {
    // Folders no other test lists, since earlier tests' fire-and-forget prunes can land late.
    const C = folder('/work/gamma');
    const D = folder('/work/delta');
    const scopesOf = (f: FolderTarget) =>
      vi.mocked(pruneOrphanCheckpointRepos).mock.calls.filter((c) => path.basename(c[1]!).includes(path.basename(f.fsPath)));
    H.store.set(C.fsPath, [session('c-1', 100)]);
    H.store.set(D.fsPath, [session('d-1', 200)]);
    const { manager } = harness([C, D]);

    await manager.getStoredSessions();
    manager.invalidateSessionsCache();
    await manager.getStoredSessions();
    await vi.waitFor(() => expect(scopesOf(C).length + scopesOf(D).length).toBe(2));

    expect(scopesOf(C)).toHaveLength(1);
    expect(scopesOf(D)).toHaveLength(1);
  });
});

describe('StorageManager: a folder that is gone', () => {
  it('lists and watches the session dir it has, and creates none for it', async () => {
    const E = folder('/work/epsilon');
    const F = folder('/work/zeta');
    H.store.set(E.fsPath, [session('e-1', 100)]);
    fs.mkdirSync(store.piSessionDir(E.fsPath), { recursive: true });
    vi.mocked(folderPresent).mockImplementation(async (candidate) => candidate !== E.fsPath && candidate !== F.fsPath);
    try {
      const { manager } = harness([E, F]);

      expect((await manager.getStoredSessions()).sessions.map((s) => s.id)).toEqual(['e-1']);
      await manager.setupSessionWatcher(E.key);
      await manager.setupSessionWatcher(F.key);
      // the watch and the orphan prune of each folder asked
      await vi.waitFor(() => expect(vi.mocked(folderPresent).mock.calls.length).toBeGreaterThanOrEqual(4));

      expect(platform.fileWatchers.watchers).toHaveLength(1);
      expect(vi.mocked(store.ensurePiSessionDir)).not.toHaveBeenCalled();
      expect(fs.existsSync(store.piSessionDir(F.fsPath))).toBe(false);
      expect(vi.mocked(pruneOrphanCheckpointRepos)).not.toHaveBeenCalled();
    } finally {
      vi.mocked(folderPresent).mockImplementation(async () => true);
    }
  });
});

describe('StorageManager.folderOf', () => {
  it('answers from the list index', async () => {
    H.store.set(B.fsPath, [session('b-1', 200)]);
    const { manager } = harness([A, B]);
    await manager.getStoredSessions();
    vi.mocked(store.resolvePiSessionFile).mockClear();

    expect(await manager.folderOf('b-1')).toBe(B);
    expect(store.resolvePiSessionFile).not.toHaveBeenCalled();
  });

  it('probes every open folder for an id the list has not seen yet', async () => {
    H.store.set(B.fsPath, [session('b-1', 200)]);
    const { manager } = harness([A, B]);

    expect(await manager.folderOf('b-1')).toBe(B);
    expect(vi.mocked(store.resolvePiSessionFile).mock.calls).toEqual([[A.fsPath, 'b-1'], [B.fsPath, 'b-1']]);
  });

  it('never names a folder that is no longer open, nor a session no open folder holds', async () => {
    H.store.set(B.fsPath, [session('b-1', 200)]);
    const h = harness([A, B]);
    await h.manager.getStoredSessions();

    h.setFolders([A]);

    expect(await h.manager.folderOf('b-1')).toBeUndefined();
    expect(await h.manager.folderOf('../../etc/passwd')).toBeUndefined();
  });
});

describe('StorageManager: live updates per folder', () => {
  it('watches each open folder\'s session dir', async () => {
    const { manager } = harness([A, B]);

    await manager.setupSessionWatcher();
    await manager.setupSessionWatcher(B.key);

    expect(platform.fileWatchers.watchers).toHaveLength(2);
  });

  it('a new session in another folder appears, labeled, in every panel', async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    const { manager, lastList } = harness([A, B]);
    await manager.getStoredSessions();

    H.store.set(B.fsPath, [session('b-new', 500)]);
    await manager.addOrUpdateSession('b-new', B.key);

    for (const hostId of ['h1', 'h2']) {
      const list = lastList(hostId)!;
      expect(list.map((s) => s.id)).toEqual(['b-new', 'a-1']);
      expect(list[0]!.workspaceFolder).toEqual({ key: B.key, label: 'beta (server)' });
    }
    expect(await manager.folderOf('b-new')).toBe(B);
  });

  it('a file created in a folder\'s session dir is listed under that folder', async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    const { manager, lastList } = harness([A, B]);
    await manager.getStoredSessions();
    await manager.setupSessionWatcher();
    const watcherB = platform.fileWatchers.watchers[1]!;

    H.store.set(B.fsPath, [session('b-new', 500)]);
    watcherB.fireCreate(fileOf(B.fsPath, 'b-new'));

    await vi.waitFor(() => expect(lastList('h1')?.map((s) => s.id)).toEqual(['b-new', 'a-1']));
    expect(lastList('h1')![0]!.workspaceFolder?.key).toBe(B.key);
  });

  it('removing a folder hides its sessions and stops its watcher; re-adding shows them again', async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    H.store.set(B.fsPath, [session('b-1', 200)]);
    const h = harness([A, B]);
    await h.manager.setupSessionWatcher();
    await h.manager.getStoredSessions();
    const watcherB = platform.fileWatchers.watchers[1]!;

    h.setFolders([A]);
    await h.manager.reloadFolders();

    expect(watcherB.disposed).toBe(true);
    expect(h.lastList('h1')!.map((s) => s.id)).toEqual(['a-1']);

    h.setFolders([A, B]);
    await h.manager.reloadFolders();

    expect(h.lastList('h2')!.map((s) => s.id)).toEqual(['b-1', 'a-1']);
    expect(platform.fileWatchers.watchers.filter((w) => !w.disposed)).toHaveLength(2);
  });

  it('an update for a folder that closed meanwhile is dropped', async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    H.store.set(B.fsPath, [session('b-1', 200)]);
    const h = harness([A, B]);
    await h.manager.getStoredSessions();
    h.setFolders([A]);
    await h.manager.reloadFolders();
    const before = h.posted.length;

    await h.manager.addOrUpdateSession('b-1', B.key);

    expect(h.posted.length).toBe(before);
  });
});

describe('StorageManager: one list load at a time', () => {
  it('concurrent callers share one load', async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    H.store.set(B.fsPath, [session('b-1', 200)]);
    const { manager } = harness([A, B]);

    const [first, second] = await Promise.all([manager.getStoredSessions(), manager.getStoredSessions(), manager.getPromptHistory(0)]);

    expect(first.sessions.map((s) => s.id)).toEqual(['b-1', 'a-1']);
    expect(second.sessions).toEqual(first.sessions);
    expect(vi.mocked(store.listPiSessions).mock.calls.map(([, cwd]) => cwd)).toEqual([A.fsPath, B.fsPath]);
  });

  it('watcher changes that land during the first load wait for it instead of starting their own', async () => {
    H.store.set(A.fsPath, [session('a-1', 100), session('a-2', 200)]);
    const { manager, lastList } = harness([A]);
    await manager.setupSessionWatcher();
    const watcher = platform.fileWatchers.watchers[0]!;
    let release!: () => void;
    vi.mocked(store.listPiSessions).mockImplementationOnce(async (_index, cwd: string) => {
      await new Promise<void>((resolve) => { release = resolve; });
      return { sessions: [...(H.store.get(cwd) ?? [])], parsed: Promise.resolve(true) };
    });

    const listing = manager.getStoredSessions();
    await vi.waitFor(() => expect(release).toBeDefined());
    watcher.fireCreate(fileOf(A.fsPath, 'a-1'));
    watcher.fireCreate(fileOf(A.fsPath, 'a-2'));
    await vi.waitFor(() => expect(store.getPiSessionMetadataByFile).toHaveBeenCalledTimes(2));
    release();
    await listing;

    await vi.waitFor(() => expect(lastList('h1')?.map((s) => s.id)).toEqual(['a-2', 'a-1']));
    expect(store.listPiSessions).toHaveBeenCalledTimes(1);
  });

  it('an invalidation during a load discards that load and the next call loads afresh', async () => {
    H.store.set(A.fsPath, [session('a-old', 100)]);
    const { manager } = harness([A]);
    let release!: () => void;
    vi.mocked(store.listPiSessions).mockImplementationOnce(async (_index, cwd: string) => {
      const snapshot = [...(H.store.get(cwd) ?? [])];
      await new Promise<void>((resolve) => { release = resolve; });
      return { sessions: snapshot, parsed: Promise.resolve(true) };
    });

    const stale = manager.getStoredSessions();
    await vi.waitFor(() => expect(release).toBeDefined());
    H.store.set(A.fsPath, [session('a-new', 200)]);
    manager.invalidateSessionsCache();
    release();

    expect((await stale).sessions.map((s) => s.id)).toEqual(['a-new']);
    expect((await manager.getStoredSessions()).sessions.map((s) => s.id)).toEqual(['a-new']);
    expect(store.listPiSessions).toHaveBeenCalledTimes(2);
  });

  it('a change event for a file whose size and mtime match the cached read does nothing', async () => {
    vi.useFakeTimers();
    try {
      H.store.set(A.fsPath, [session('a-1', 100)]);
      const { manager, posted } = harness([A]);
      await manager.getStoredSessions();
      await manager.setupSessionWatcher();
      vi.mocked(store.currentCachedRow).mockResolvedValueOnce(session('a-1', 100));
      const before = posted.length;

      platform.fileWatchers.watchers[0]!.fireChange(fileOf(A.fsPath, 'a-1'));
      await vi.runAllTimersAsync();

      expect(store.currentCachedRow).toHaveBeenCalledWith(expect.anything(), fileOf(A.fsPath, 'a-1'));
      expect(store.getPiSessionMetadataByFile).not.toHaveBeenCalled();
      expect(posted.length).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a change event whose cached row differs from the list row applies it without reading the file', async () => {
    vi.useFakeTimers();
    try {
      H.store.set(A.fsPath, [session('a-1', 100), session('a-2', 200)]);
      const { manager, lastList } = harness([A]);
      await manager.getStoredSessions();
      await manager.setupSessionWatcher();
      vi.mocked(store.currentCachedRow).mockResolvedValueOnce(session('a-1', 300, { messageCount: 4 }));

      platform.fileWatchers.watchers[0]!.fireChange(fileOf(A.fsPath, 'a-1'));
      await vi.runAllTimersAsync();

      expect(lastList('h1')!.map((s) => [s.id, s.messageCount])).toEqual([['a-1', 4], ['a-2', undefined]]);
      expect(store.getPiSessionMetadataByFile).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  // Main re-reads a project's rows only on a change event, and a design chat's row shows the version it finished.
  it("announces a design chat's newly finished version", async () => {
    vi.useFakeTimers();
    try {
      const design = { designId: 'contacts-1a2b3c4d.design', parentSessionId: 'a-0' };
      H.store.set(A.fsPath, [session('a-1', 100, { design })]);
      const { manager } = harness([A]);
      await manager.getStoredSessions();
      await manager.setupSessionWatcher();
      const changes: unknown[] = [];
      manager.onDidChangeSessions((change) => changes.push(change));
      vi.mocked(store.currentCachedRow).mockResolvedValueOnce(session('a-1', 300, { design: { ...design, finishedVersion: 1 } }));

      platform.fileWatchers.watchers[0]!.fireChange(fileOf(A.fsPath, 'a-1'));
      await vi.runAllTimersAsync();

      // the row's read of its design's link.json is real IO, which no fake timer settles
      await vi.waitFor(() => expect(changes).toEqual([{ projectKey: A.key }]));
      expect((await manager.sessionsOf(A.key))[0]?.design).toEqual({ ...design, finishedVersion: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  // A rewind takeover changes only link.json, so the old chat's row is read again by its panel (onSessionPersisted).
  it("marks a design chat superseded while its design's link.json names another chat, and announces the change", async () => {
    const design = { designId: 'contacts-1a2b3c4d.design', parentSessionId: 'a-0' };
    const stateDir = designStateDirOf(design.designId);
    const linkTo = (designSessionId: string, superseded: string[]) =>
      updateDesignLink(stateDir, () => ({ schemaVersion: 1, designId: design.designId, folder: '/d', title: 'Contacts', parentSessionId: 'a-0', designSessionId, superseded }));
    try {
      H.store.set(A.fsPath, [session('a-1', 100, { design }), session('a-2', 200, { design })]);
      await linkTo('a-1', []);
      const { manager } = harness([A]);
      expect((await manager.sessionsOf(A.key)).map((s) => [s.id, s.design?.superseded])).toEqual([['a-2', true], ['a-1', undefined]]);
      const changes: unknown[] = [];
      manager.onDidChangeSessions((change) => changes.push(change));

      await linkTo('a-2', ['a-1']);
      await manager.addOrUpdateSession('a-1', A.key);
      await manager.addOrUpdateSession('a-2', A.key);

      expect(changes).toEqual([{ projectKey: A.key }, { projectKey: A.key }]);
      expect((await manager.sessionsOf(A.key)).map((s) => [s.id, s.design])).toEqual([['a-2', design], ['a-1', { ...design, superseded: true }]]);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('a rejected load rejects its callers, and the next call loads afresh', async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    const { manager } = harness([A]);
    vi.mocked(store.listPiSessions).mockRejectedValueOnce(new Error('EACCES'));

    await expect(manager.getStoredSessions()).rejects.toThrow('EACCES');
    expect((await manager.getStoredSessions()).sessions.map((s) => s.id)).toEqual(['a-1']);
  });

  it('a caller whose load was overtaken by an invalidation gets the newer load even when the old one rejects', async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    const { manager } = harness([A]);
    let fail: (() => void) | undefined;
    vi.mocked(store.listPiSessions).mockImplementationOnce(async () => {
      await new Promise<void>((_resolve, reject) => { fail = () => reject(new Error('EACCES')); });
      return { sessions: [], parsed: Promise.resolve(true) };
    });

    const listing = manager.getStoredSessions();
    await vi.waitFor(() => expect(fail).toBeDefined());
    manager.invalidateSessionsCache();
    fail!();

    expect((await listing).sessions.map((s) => s.id)).toEqual(['a-1']);
  });

  it('a watcher change whose load rejects is logged, not left unhandled', async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    const { manager } = harness([A]);
    await manager.setupSessionWatcher();
    vi.mocked(store.listPiSessions).mockRejectedValueOnce(new Error('EACCES'));

    platform.fileWatchers.watchers[0]!.fireChange(fileOf(A.fsPath, 'a-1'));

    await vi.waitFor(() => expect(vi.mocked(log).mock.calls.some(([msg]) => String(msg).includes('change upsert failed'))).toBe(true));
  });
});

/** The next load answers with the store's rows and keeps its `onParsed` for the test to call, and `end` to end its parse. */
function captureParsed(): (() => (rows: StoredSession[]) => void) & { end: (complete?: boolean) => void } {
  let onParsed: ((rows: StoredSession[]) => void) | undefined;
  let end!: (complete: boolean) => void;
  const parsed = new Promise<boolean>((resolve) => { end = resolve; });
  vi.mocked(store.listPiSessions).mockImplementationOnce(async (_index, cwd: string, onRows) => {
    onParsed = onRows;
    return { sessions: [...(H.store.get(cwd) ?? [])], parsed };
  });
  return Object.assign(() => onParsed!, { end: (complete = true) => end(complete) });
}

describe('StorageManager: rows the index parses after the list loaded', () => {
  it('are upserted into the loaded list, with one push and one change event for batches that arrive together', async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    const parsed = captureParsed();
    const { manager, posted, lastList } = harness([A]);
    const changes: unknown[] = [];
    manager.onDidChangeSessions((change) => changes.push(change));
    expect((await manager.getStoredSessions()).sessions.map((s) => s.id)).toEqual(['a-1']);
    const before = posted.length;

    parsed()([session('a-2', 200)]);
    parsed()([session('a-3', 50)]);

    await vi.waitFor(() => expect(lastList('h1')?.map((s) => s.id)).toEqual(['a-2', 'a-1', 'a-3']));
    // One first page to each of the two panels.
    expect(posted.length - before).toBe(2);
    expect(changes).toEqual([{ projectKey: A.key }]);
    expect(lastList('h1')!.every((s) => s.workspaceFolder?.key === A.key)).toBe(true);
  });

  it('a list some file of which yielded no row is no basis for a decision, though the prompt history still reads it', async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    const parsed = captureParsed();
    const { manager } = harness([A]);
    await manager.sessionsOf(A.key);

    parsed.end(false);

    await expect(manager.completeSessionsOf(A.key)).rejects.toThrow(/incomplete/);
    expect((await manager.getPromptHistory(0)).history).toEqual(['newest prompt']);
  });

  // a complete list is what unstars chats, so a key with no open folder is unknown, never a folder with no chats
  it('a complete list for a key not open rejects, while an open folder with no chats answers empty', async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    const { manager } = harness([A, B]);

    await expect(manager.completeSessionsOf('/work/gamma')).rejects.toThrow(/not open/);
    await expect(manager.completeSessionsOf(B.key)).resolves.toEqual([]);
    expect((await manager.completeSessionsOf(A.key)).map((s) => s.id)).toEqual(['a-1']);
  });

  it('are all applied before a complete list or the prompt history answers', async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    const parsed = captureParsed();
    const { manager } = harness([A]);
    expect((await manager.sessionsOf(A.key)).map((s) => s.id)).toEqual(['a-1']);
    let complete: string[] | undefined;
    const completing = manager.completeSessionsOf(A.key).then((rows) => { complete = rows.map((s) => s.id); });
    const history = manager.getPromptHistory(0);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(complete).toBeUndefined();
    expect(store.extractPiPromptHistory).not.toHaveBeenCalled();

    parsed()([session('a-2', 200)]);
    parsed.end();
    await Promise.all([completing, history]);

    expect(complete).toEqual(['a-2', 'a-1']);
    const [, , sessions] = vi.mocked(store.extractPiPromptHistory).mock.calls[0]!;
    expect(sessions.map((s) => s.id)).toEqual(['a-2', 'a-1']);
  });

  it('never land on a list loaded after an invalidation', async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    const parsed = captureParsed();
    const { manager } = harness([A]);
    await manager.getStoredSessions();
    manager.invalidateSessionsCache();
    await manager.getStoredSessions();

    parsed()([session('a-stale', 999)]);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect((await manager.getStoredSessions()).sessions.map((s) => s.id)).toEqual(['a-1']);
  });

  it('never replace a row read since the list loaded, nor bring back a deleted session', async () => {
    H.store.set(A.fsPath, [session('a-1', 100, { customTitle: 'fresh' }), session('a-2', 50)]);
    const parsed = captureParsed();
    const { manager, lastList } = harness([A]);
    await manager.getStoredSessions();
    await manager.setupSessionWatcher();
    const watcher = platform.fileWatchers.watchers[0]!;
    watcher.fireChange(fileOf(A.fsPath, 'a-1'));
    await vi.waitFor(() => expect(store.getPiSessionMetadataByFile).toHaveBeenCalled());
    watcher.fireDelete(fileOf(A.fsPath, 'a-2'));

    parsed()([session('a-1', 100, { customTitle: 'stale' }), session('a-2', 50)]);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(lastList('h1')!.map((s) => [s.id, s.customTitle])).toEqual([['a-1', 'fresh']]);
  });
});

describe('StorageManager: changes that land during a list load', () => {
  /** Makes the next load snapshot the store as it is now, then wait for `release`. */
  function gateNextLoad(): { started: () => boolean; release: () => void } {
    let release: (() => void) | undefined;
    vi.mocked(store.listPiSessions).mockImplementationOnce(async (_index, cwd: string) => {
      const snapshot = [...(H.store.get(cwd) ?? [])];
      await new Promise<void>((resolve) => { release = resolve; });
      return { sessions: snapshot, parsed: Promise.resolve(true) };
    });
    return { started: () => release !== undefined, release: () => release!() };
  }

  it('an upsert read before a rename never overwrites the list loaded after it', async () => {
    H.store.set(A.fsPath, [session('a-1', 100, { customTitle: 'first' })]);
    const { manager, lastList } = harness([A]);
    const gate = gateNextLoad();
    const listing = manager.getStoredSessions();
    await vi.waitFor(() => expect(gate.started()).toBe(true));

    const upsert = manager.addOrUpdateSession('a-1', A.key);
    await vi.waitFor(() => expect(store.getPiSessionMetadata).toHaveBeenCalled());
    H.store.set(A.fsPath, [session('a-1', 100, { customTitle: 'second' })]);
    manager.invalidateSessionsCache();
    gate.release();
    await Promise.all([listing, upsert]);

    expect((await manager.getStoredSessions()).sessions.map((s) => s.customTitle)).toEqual(['second']);
    expect(lastList('h1')).toBeUndefined();
  });

  it('an upsert read before a delete does not bring the row back', async () => {
    H.store.set(A.fsPath, [session('a-1', 100), session('a-2', 200)]);
    const { manager } = harness([A]);
    const gate = gateNextLoad();
    const listing = manager.getStoredSessions();
    await vi.waitFor(() => expect(gate.started()).toBe(true));

    const upsert = manager.addOrUpdateSession('a-2', A.key);
    await vi.waitFor(() => expect(store.getPiSessionMetadata).toHaveBeenCalled());
    H.store.set(A.fsPath, [session('a-1', 100)]);
    manager.invalidateSessionsCache();
    gate.release();
    await Promise.all([listing, upsert]);

    expect((await manager.getStoredSessions()).sessions.map((s) => s.id)).toEqual(['a-1']);
  });

  it('a watcher upsert for a folder removed while it waited on the load is dropped', async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    const h = harness([A, B]);
    await h.manager.setupSessionWatcher();
    const watcherB = platform.fileWatchers.watchers[1]!;
    const gate = gateNextLoad();
    const listing = h.manager.getStoredSessions();
    await vi.waitFor(() => expect(gate.started()).toBe(true));

    H.store.set(B.fsPath, [session('b-new', 500)]);
    watcherB.fireCreate(fileOf(B.fsPath, 'b-new'));
    await vi.waitFor(() => expect(store.getPiSessionMetadataByFile).toHaveBeenCalled());
    h.setFolders([A]);
    await h.manager.reloadFolders();
    gate.release();
    await listing;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.lastList('h1')!.map((s) => s.id)).toEqual(['a-1']);
    expect((await h.manager.getStoredSessions()).sessions.map((s) => s.id)).toEqual(['a-1']);
  });

  it('a file deleted during a load is not listed by it', async () => {
    H.store.set(A.fsPath, [session('a-1', 100), session('a-2', 200)]);
    const { manager } = harness([A]);
    await manager.setupSessionWatcher();
    const gate = gateNextLoad();
    const listing = manager.getStoredSessions();
    await vi.waitFor(() => expect(gate.started()).toBe(true));

    H.store.set(A.fsPath, [session('a-1', 100)]);
    platform.fileWatchers.watchers[0]!.fireDelete(fileOf(A.fsPath, 'a-2'));
    gate.release();

    expect((await listing).sessions.map((s) => s.id)).toEqual(['a-1']);
  });
});

describe("StorageManager: a worktree chat's row (AD12 Listing)", () => {
  const W = path.resolve('/work/worktrees/alpha/aaaaaaaa');
  const WORKTREE = { worktreeId: 'aaaaaaaa', place: 'worktree' as const };
  let lookup: { dispose(): void };
  beforeEach(() => {
    lookup = installWorktreeProjectLookup({
      projectOf: (folderPath) => (folderPath === W ? A.fsPath : undefined),
      recordsOfProject: (projectPath) => (projectPath === A.fsPath ? [{ workingFolder: W, kind: 'chat' }] : []),
      get: (id) => (id === 'aaaaaaaa' ? { workingFolder: W, projectPath: A.fsPath } : undefined),
      chatRecordFor: () => undefined,
    });
  });
  afterEach(() => lookup.dispose());

  // Main reads an unloaded chat's worktree badge from this row; a row without it reads as a plain project-folder chat.
  it('a change to a session listed from a registry folder keeps where it was listed from and its worktree entry', async () => {
    vi.useFakeTimers();
    try {
      H.store.set(W, [session('w-1', 100, { worktree: WORKTREE })]);
      const { manager } = harness([A]);
      expect((await manager.sessionsOf(A.key)).map((s) => [s.id, s.listedFrom, s.worktree])).toEqual([['w-1', W, WORKTREE]]);
      await manager.setupSessionWatcher();
      vi.mocked(store.currentCachedRow).mockResolvedValueOnce(session('w-1', 300, { messageCount: 4, worktree: WORKTREE }));

      platform.fileWatchers.watcher(store.ensurePiSessionDir(W), '*.jsonl').fireChange(fileOf(W, 'w-1'));
      await vi.runAllTimersAsync();

      expect((await manager.sessionsOf(A.key)).map((s) => [s.id, s.messageCount, s.listedFrom, s.worktree])).toEqual([['w-1', 4, W, WORKTREE]]);
    } finally {
      vi.useRealTimers();
    }
  });

  // A chat working in its worktree announces its session under the worktree's folder, which no open project is.
  it('a session a chat in a registry folder announces is listed under the project at once, with where its file is, and its dir is watched', async () => {
    const { manager } = harness([A]);
    expect(await manager.sessionsOf(A.key)).toEqual([]);
    H.store.set(W, [session('w-new', 200, { worktree: WORKTREE })]);

    await manager.addOrUpdateSession('w-new', folderKey(W));
    await manager.setupSessionWatcher(folderKey(W));

    expect((await manager.sessionsOf(A.key)).map((s) => [s.id, s.preview, s.listedFrom, s.worktree])).toEqual([['w-new', 'preview w-new', W, WORKTREE]]);
    expect(platform.fileWatchers.watcher(store.ensurePiSessionDir(W), '*.jsonl').disposed).toBe(false);
  });

  it("a row the project's own dir parses after the list replaces the row a registry folder listed for that session", async () => {
    H.store.set(W, [session('dup', 100, { preview: 'listed from the worktree dir', worktree: WORKTREE })]);
    // The project's own dir lists first, and its copy of the session is a miss the index parses later.
    const parsed = captureParsed();
    const { manager } = harness([A]);
    expect((await manager.sessionsOf(A.key)).map((s) => [s.id, s.listedFrom])).toEqual([['dup', W]]);

    parsed()([session('dup', 100, { preview: 'own', worktree: WORKTREE })]);

    await vi.waitFor(async () => expect((await manager.sessionsOf(A.key)).map((s) => [s.preview, s.listedFrom])).toEqual([['own', undefined]]));
  });

  it('watches a registry folder\'s session dir without creating it, and stops once its record is gone', async () => {
    let records: Array<{ workingFolder: string; kind: 'chat' | 'adopted' }> = [{ workingFolder: W, kind: 'chat' }];
    lookup.dispose();
    lookup = installWorktreeProjectLookup({
      projectOf: (folderPath) => (folderPath === W ? A.fsPath : undefined),
      recordsOfProject: (projectPath) => (projectPath === A.fsPath ? records : []),
      get: () => undefined,
      chatRecordFor: () => undefined,
    });
    const dir = (store as unknown as { piSessionDir: (cwd: string) => string }).piSessionDir(W);
    fs.rmSync(dir, { recursive: true, force: true });
    const { manager } = harness([A]);
    await manager.setupSessionWatcher();
    const watcher = platform.fileWatchers.watcher(dir, '*.jsonl');
    expect(fs.existsSync(dir)).toBe(false);
    records = [];
    await manager.reloadFolders();
    expect(watcher.disposed).toBe(true);
    expect(platform.fileWatchers.watcher(store.ensurePiSessionDir(A.fsPath), '*.jsonl').disposed).toBe(false);
  });
});

// docs/invariants.md "Worktree chats", Ownership: a session belongs to the project its latest worktree entry's record names,
// else to the folder its header names; these mocked rows name none, so each lists by its directory, a deleted adopted
// worktree's under that record's project (rule 18).
describe('StorageManager: a chat worktree open as a project itself (AD12 Listing)', () => {
  const W = path.resolve('/work/worktrees/alpha/aaaaaaaa');
  const W2 = path.resolve('/work/worktrees/alpha/bbbbbbbb');
  const GONE = path.resolve('/work/alpha-adopted');
  const AW = folder(W);
  const records = [
    { id: 'aaaaaaaa', kind: 'chat', projectPath: A.fsPath, workingFolder: W },
    { id: 'bbbbbbbb', kind: 'chat', projectPath: A.fsPath, workingFolder: W2 },
    { id: 'cccccccc', kind: 'adopted', projectPath: A.fsPath, workingFolder: GONE, deletedAt: 1 },
  ] as unknown as WorktreeRecord[];
  const inW = { worktreeId: 'aaaaaaaa', place: 'worktree' as const };
  const inW2 = { worktreeId: 'bbbbbbbb', place: 'worktree' as const };
  const resolveOriginal = vi.mocked(store.resolvePiSessionFile).getMockImplementation()!;
  let lookup: { dispose(): void };
  beforeEach(() => {
    lookup = installWorktreeProjectLookup({
      projectOf: (folderPath) => records.find((r) => r.kind === 'chat' && folderKey(r.workingFolder) === folderKey(folderPath))?.projectPath,
      recordsOfProject: (projectPath) => recordsListedUnder(records, projectPath, () => true),
      get: (id) => records.find((r) => r.id === id),
      chatRecordFor: () => undefined,
    });
    // rule 1: a session of any folder of the project is found from each of them
    vi.mocked(store.resolvePiSessionFile).mockImplementation(async (cwd: string, id: string) => {
      const owner = H.store.has(cwd) && H.store.get(cwd)!.some((s) => s.id === id) ? cwd : [A.fsPath, W, W2, GONE].find((dir) => H.store.get(dir)?.some((s) => s.id === id));
      return owner === undefined ? null : fileOf(owner, id);
    });
  });
  afterEach(() => {
    lookup.dispose();
    vi.mocked(store.resolvePiSessionFile).mockImplementation(resolveOriginal);
  });

  it("lists the project's sessions in the folder's session directory under the project, and only the folder's own under the folder", async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    // w-cleared: a /clear of the project's chat working in the worktree
    H.store.set(W, [session('w-own', 300), session('w-cleared', 400, { worktree: inW })]);
    H.store.set(W2, [session('w2-1', 200, { worktree: inW2 }), session('w2-own', 250)]);
    H.store.set(GONE, [session('gone-own', 50)]);
    const { manager } = harness([A, AW]);
    expect((await manager.sessionsOf(AW.key)).map((s) => s.id)).toEqual(['w-own']);
    expect((await manager.sessionsOf(A.key)).map((s) => [s.id, s.listedFrom])).toEqual([['w-cleared', W], ['w2-1', W2], ['a-1', undefined], ['gone-own', GONE]]);
  });

  it('lists no session of its project while that project is not open, and watches only its own directory', async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    H.store.set(W, [session('w-own', 300), session('w-cleared', 400, { worktree: inW })]);
    H.store.set(W2, [session('w2-1', 200, { worktree: inW2 })]);
    const { manager } = harness([AW]);
    expect((await manager.sessionsOf(AW.key)).map((s) => s.id)).toEqual(['w-own']);
    await manager.setupSessionWatcher();
    expect(platform.fileWatchers.watchers.map((w) => w.base)).toEqual([store.piSessionDir(W)]);
  });

  it('names the project a session belongs to, whichever open folder finds its file, and none for a project that is not open', async () => {
    H.store.set(A.fsPath, [session('a-1', 100)]);
    H.store.set(W, [session('w-own', 300), session('w-cleared', 400, { worktree: inW })]);
    const both = harness([AW, A]).manager;
    expect([await both.folderOf('a-1'), await both.folderOf('w-cleared'), await both.folderOf('w-own')]).toEqual([A, A, AW]);
    const worktreeOnly = harness([AW]).manager;
    expect([await worktreeOnly.folderOf('w-cleared'), await worktreeOnly.folderOf('w-own')]).toEqual([undefined, AW]);
  });

  // A chat handed off into the worktree keeps its file in the project's session directory; a /clear there makes one in the folder's.
  it('lists a session the worktree folder announces under the project its entry names', async () => {
    H.store.set(A.fsPath, [session('h-1', 100, { worktree: inW })]);
    const { manager } = harness([A, AW]);
    expect((await manager.sessionsOf(A.key)).map((s) => s.id)).toEqual(['h-1']);
    H.store.set(A.fsPath, [session('h-1', 200, { customTitle: 'renamed', worktree: inW })]);
    H.store.set(W, [session('w-cleared', 300, { worktree: inW })]);
    await manager.addOrUpdateSession('h-1', AW.key);
    await manager.addOrUpdateSession('w-cleared', AW.key);
    expect(await manager.sessionsOf(AW.key)).toEqual([]);
    expect((await manager.sessionsOf(A.key)).map((s) => [s.id, s.customTitle, s.listedFrom])).toEqual([['w-cleared', undefined, W], ['h-1', 'renamed', undefined]]);
  });

  it('announces both projects when an update moves a session from one project to the other', async () => {
    H.store.set(W, [session('w-x', 300)]);
    const { manager } = harness([A, AW]);
    expect((await manager.sessionsOf(AW.key)).map((s) => s.id)).toEqual(['w-x']);
    const changes: StoredSessionsChange[] = [];
    manager.onDidChangeSessions((change) => changes.push(change));
    // its latest entry now names the project's worktree, whose record makes it the project's
    H.store.set(W, [session('w-x', 400, { worktree: inW })]);

    await manager.addOrUpdateSession('w-x', AW.key);

    expect(changes).toHaveLength(2);
    expect(changes).toEqual(expect.arrayContaining([{ projectKey: A.key }, { projectKey: AW.key }]));
    expect((await manager.sessionsOf(A.key)).map((s) => s.id)).toEqual(['w-x']);
  });

  it("files a session the folder's own directory reports under the project its entry names, and the folder's own chat under the folder", async () => {
    const { manager } = harness([A, AW]);
    await manager.getStoredSessions();
    await manager.setupSessionWatcher();
    H.store.set(W, [session('w-cleared', 400, { worktree: inW }), session('w-own', 300)]);
    const watcher = platform.fileWatchers.watcher(store.piSessionDir(W), '*.jsonl');
    watcher.fireCreate(fileOf(W, 'w-cleared'));
    watcher.fireCreate(fileOf(W, 'w-own'));
    await vi.waitFor(async () => expect((await manager.sessionsOf(A.key)).map((s) => [s.id, s.listedFrom])).toEqual([['w-cleared', W]]));
    await vi.waitFor(async () => expect((await manager.sessionsOf(AW.key)).map((s) => s.id)).toEqual(['w-own']));
  });
});

describe('re-listing after a worktree registry change', () => {
  const inertWatchers = {
    watch: () => ({ ready: Promise.resolve(), onDidCreate: () => ({ dispose: () => undefined }), onDidChange: () => ({ dispose: () => undefined }), onDidDelete: () => ({ dispose: () => undefined }), dispose: () => undefined }),
    watchWorkspace: () => { throw new Error('unused'); },
    onDidRenameFiles: () => ({ dispose: () => undefined }),
  };

  it('re-lists when a record is added, removed or marked deleted, never for a write that changes none of them', async () => {
    const root = fs.mkdtempSync(path.join(H.tmpRoot, 'registry-'));
    const registry = new WorktreeRegistry({ rootDir: root, watcherFactory: inertWatchers, log: () => undefined });
    const relist = vi.fn();
    const subscription = onListingChange(registry, relist);
    const worktreeRoot = worktreeFolderFor(root, A.fsPath, 'aaaaaaaa');
    const record = await registry.addChat({ id: 'aaaaaaaa', kind: 'chat', projectPath: A.fsPath, repositoryRoot: A.fsPath, worktreeRoot, workingFolder: worktreeRoot, branch: 'damocles/x', baseCommit: 'a'.repeat(40), createdAt: 1 });
    expect(relist).toHaveBeenCalledTimes(1);
    await registry.markUsed(record.id);
    await registry.update(record.id, { lastAppliedTree: 'b'.repeat(40), baseCommit: 'c'.repeat(40) });
    expect(relist).toHaveBeenCalledTimes(1);
    await registry.markDeleted(record.id);
    expect(relist).toHaveBeenCalledTimes(2);
    subscription.dispose();
    registry.dispose();
  });
});

describe('StorageManager: the listed session directories', () => {
  const W = path.resolve('/work/worktrees/alpha/dddddddd');

  it('reads the registry once per reload, never on a session update or a watcher event', async () => {
    const recordsOfProject = vi.fn((projectPath: string) => (projectPath === A.fsPath ? [{ workingFolder: W, kind: 'chat' as const }] : []));
    const lookup = installWorktreeProjectLookup({ projectOf: () => undefined, recordsOfProject, get: () => undefined, chatRecordFor: () => undefined });
    try {
      H.store.set(A.fsPath, [session('a-1', 100)]);
      const { manager } = harness([A, B]);
      await manager.reloadFolders();
      expect(recordsOfProject).toHaveBeenCalledTimes(2);
      recordsOfProject.mockClear();

      H.store.set(A.fsPath, [session('a-1', 100), session('a-2', 300)]);
      await manager.addOrUpdateSession('a-2', A.key);
      await manager.setupSessionWatcher(A.key);
      vi.mocked(store.currentCachedRow).mockResolvedValueOnce(session('a-1', 200, { customTitle: 'renamed' }));
      platform.fileWatchers.watcher(store.ensurePiSessionDir(A.fsPath), '*.jsonl').fireCreate(fileOf(A.fsPath, 'a-1'));
      await vi.waitFor(async () => expect((await manager.sessionsOf(A.key)).map((s) => [s.id, s.customTitle])).toEqual([['a-2', undefined], ['a-1', 'renamed']]));

      expect(recordsOfProject).not.toHaveBeenCalled();
    } finally {
      lookup.dispose();
    }
  });

  // An 8.3 short name or a link to the watched directory: the event's path need not spell the directory as it was watched.
  it('applies a watcher event whose path spells the watched directory another way', async () => {
    const inert = { dispose: () => undefined };
    const created: Array<(filePath: string) => void> = [];
    const fileWatchers = {
      watch: () => ({ ready: Promise.resolve(), onDidCreate: (cb: (filePath: string) => void) => { created.push(cb); return inert; }, onDidChange: () => inert, onDidDelete: () => inert, dispose: () => undefined }),
      watchWorkspace: () => { throw new Error('unused'); },
      onDidRenameFiles: () => inert,
    };
    H.store.set(A.fsPath, [session('a-1', 100)]);
    const manager = new StorageManager({
      folders: () => [A],
      isMultiRoot: () => false,
      postMessage: () => undefined,
      getPanels: () => new Map(),
      liveSession: () => undefined,
      fileWatchers,
      metaIndex: { close: async () => undefined } as unknown as SessionMetaIndex,
    });
    expect((await manager.sessionsOf(A.key)).map((s) => s.customTitle)).toEqual([undefined]);
    await manager.setupSessionWatcher();
    vi.mocked(store.currentCachedRow).mockResolvedValueOnce(session('a-1', 200, { customTitle: 'renamed' }));

    for (const onCreate of created) onCreate(path.join(H.tmpRoot, 'linked-sessions', path.basename(fileOf(A.fsPath, 'a-1'))));

    await vi.waitFor(async () => expect((await manager.sessionsOf(A.key)).map((s) => s.customTitle)).toEqual(['renamed']));
  });

  // pi's encoding maps both folders to one session directory.
  it('applies an update from either of two open projects whose session directories collide', async () => {
    const first = folder('/a-b/c');
    const second = folder('/a/b-c');
    const shared: StoredSession[] = [];
    H.store.set(first.fsPath, shared);
    H.store.set(second.fsPath, shared);
    const { manager } = harness([first, second]);
    expect(await manager.getStoredSessions()).toMatchObject({ sessions: [] });
    shared.push(session('second-new', 500));

    await manager.addOrUpdateSession('second-new', second.key);

    expect((await manager.storedSession('second-new'))?.id).toBe('second-new');
  });
});
