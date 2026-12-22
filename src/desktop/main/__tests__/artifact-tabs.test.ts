import { beforeEach, describe, expect, it, vi } from 'vitest';

const webPreferences: unknown[] = vi.hoisted(() => []);
vi.mock('electron', async () => (await import('./fake-views-electron')).fakeViewsElectron(webPreferences));

import { nativeImage } from 'electron';
import type { ArtifactPageResult } from '../../../shared/artifact-page-api';
import { MAX_ARTIFACT_TABS } from '../../preload/shell-channels';
import { installArtifactBridge } from '../artifacts/artifact-bridge';
import { ArtifactTabs, ClosingArtifactViews, thumbnailJpeg, type ArtifactChat, type ArtifactSupport, type ArtifactTabsDeps } from '../artifacts/artifact-tabs';
import { MAX_LIVE_PAGE_VIEWS } from '../page-views';
import { chatTabKey } from '../chat-tab-keys';
import { fakeWindow, type FakeContents, type FakeView } from './fake-views-electron';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const CHAT_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const ARTIFACT = `${CHAT_ID}.release-dashboard`;
const local: ArtifactChat = { panelId: 'chat-1', authority: 'local' };
const remote: ArtifactChat = { panelId: 'chat-2', authority: 'ssh:box' };

interface Harness {
  readonly tabs: ArtifactTabs;
  readonly window: ReturnType<typeof fakeWindow>;
  readonly deps: ArtifactTabsDeps;
  active: string | null;
  support: ArtifactSupport;
  stateSupported: boolean;
  stateBytes: number;
  versionsSupported: boolean;
  latest: number;
  missing: Set<string>;
  readonly leases: Array<[string, boolean]>;
  readonly saved: Array<[string, unknown]>;
  readonly thumbnails: Uint8Array[];
  actionsSupported: boolean;
  grants: Array<{ readonly kind: 'model' }>;
  readonly dismissed: Set<string>;
  // each chat whose tab order keys the editor moved to another chat panel id, from and to
  readonly rekeyed: Array<[string, string]>;
  clock: number;
}

function setUp(): Harness {
  webPreferences.length = 0;
  const window = fakeWindow(1600);
  const h = { active: null, support: 'yes', stateSupported: true, stateBytes: 42, versionsSupported: false, latest: 7, missing: new Set<string>(), leases: [], saved: [], thumbnails: [], actionsSupported: true, grants: [], dismissed: new Set<string>(), rekeyed: [], clock: 1_000 } as unknown as Harness;
  const deps: ArtifactTabsDeps = {
    editor: {
      activeTabId: () => h.active,
      activateBrowserTab: (tabId) => {
        h.active = tabId;
        h.tabs.activeChanged(tabId);
      },
      leaveBrowserTab: () => {
        h.active = null;
        h.tabs.activeChanged(null);
      },
      browserTabsChanged: () => undefined,
      rekeyChat: (from, to) => {
        h.rekeyed.push([from, to]);
      },
    },
    window: window as unknown as ArtifactTabsDeps['window'],
    onRestack: vi.fn(),
    support: () => h.support,
    info: async (_chat, artifactId) => (h.missing.has(artifactId) ? undefined : { title: 'Release\u202e dashboard', path: `/home/u/.damocles/artifacts/${artifactId}/index.html` }),
    watch: async (_chat, artifactId, lease) => {
      h.leases.push([artifactId, lease]);
    },
    thumbnailPut: async (_chat, _artifactId, jpeg) => {
      h.thumbnails.push(jpeg);
    },
    themeCss: async () => ':root {}',
    setTabs: (panelId, tabs) => h.saved.push([panelId, tabs]),
    retainingStates: () => false,
    hostName: (authority) => (authority === 'local' ? undefined : 'box'),
    copy: vi.fn(async () => undefined),
    focusHost: vi.fn(),
    updateServer: vi.fn(async () => undefined),
    focusAway: vi.fn(),
    focusPart: vi.fn(),
    log: () => undefined,
    sessionReady: async () => undefined,
    preloadPath: '/app/dist/desktop/preload-artifact.js',
    stateSupported: () => h.stateSupported,
    stateKeys: vi.fn(async () => ({ bytes: h.stateBytes })),
    stateClear: vi.fn(async () => ({ bytes: 0 })),
    clearStateFailed: vi.fn(),
    showGallery: vi.fn(),
    attach: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
    versionsSupported: () => h.versionsSupported,
    history: vi.fn(async () => ({ count: 2, oldest: h.latest - 1, bytes: 750_000, rows: [{ version: h.latest, createdAt: 1, source: 'agent' as const, chatId: CHAT_ID, chatTitle: 'Release planning' }, { version: h.latest - 1, createdAt: 0, source: 'user' as const, chatId: CHAT_ID, chatTitle: 'Release planning' }] })),
    restore: vi.fn(async () => ({ version: 9, unrecorded: 8 })),
    prune: vi.fn(async () => ({ deleted: 1, bytes: 500 })),
    userSaved: vi.fn(async () => undefined),
    restored: vi.fn(),
    editSource: vi.fn(async () => undefined),
    exportArtifact: vi.fn(async () => undefined),
    openInBrowser: vi.fn(async () => undefined),
    revoke: vi.fn(),
    fixWithAgent: vi.fn(async () => ({ sent: 'prompt' as const })),
    fixRefused: vi.fn(),
    actionsSupported: () => h.actionsSupported,
    access: vi.fn(async () => ({ grants: [...h.grants] })),
    accessAnswer: vi.fn(async () => undefined),
    accessReset: vi.fn(async () => {
      h.grants = [];
    }),
    importedNoticeDismissed: (authority, artifactId) => h.dismissed.has(`${authority}
${artifactId}`),
    dismissImportedNotice: vi.fn(async (authority: string, artifactId: string) => {
      h.dismissed.add(`${authority}
${artifactId}`);
    }),
    closing: new ClosingArtifactViews(),
    platform: 'win32',
    now: () => h.clock,
    thumbnailDelayMs: 0,
  };
  Object.assign(h, { window, deps, tabs: new ArtifactTabs(deps) });
  return h;
}

const views = (h: Harness): FakeView[] => h.window.children as FakeView[];

/** Opens the artifact in the selected chat, lets its facts and page load, and reports the page area. */
async function shown(h: Harness, artifactId = ARTIFACT, chat = local): Promise<{ tabId: string; contents: FakeContents }> {
  h.tabs.open(chat, artifactId);
  await flush();
  const tabId = h.active!;
  h.tabs.setBounds({ tabId, bounds: { x: 300, y: 100, width: 640, height: 400 }, radius: 6, zoomFactor: 1.25 });
  const view = views(h).at(-1)!;
  view.webContents.emit('did-finish-load');
  await flush();
  return { tabId, contents: view.webContents };
}

const artifactOf = (h: Harness) => h.tabs.tabs()[0]!.artifact!;

// a presented frame within the thumbnail's size, whose JPEG is `jpeg`
const presented = (jpeg: string) => ({ isEmpty: () => false, getSize: () => ({ width: 480, height: 300 }), toJPEG: () => Buffer.from(jpeg) }) as never;

let h: Harness;
beforeEach(() => {
  h = setUp();
  h.tabs.chatSelected(local);
  h.tabs.chatSelected(remote);
  h.tabs.chatSelected(local);
});

describe('artifact views', () => {
  it("builds each view with D79's preferences and the artifact preload, on its own damocles-artifact origin, shown at the shell's zoom", async () => {
    const { contents } = await shown(h);
    expect(webPreferences).toEqual([expect.objectContaining({ partition: 'artifact-preview', preload: '/app/dist/desktop/preload-artifact.js', sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: true, disableDialogs: true, devTools: false, spellcheck: false, webviewTag: false, focusOnNavigation: false })]);
    expect(contents.loadURL).toHaveBeenCalledWith(expect.stringMatching(/^damocles-artifact:\/\/[0-9a-f]{32}\/index\.html$/));
    const token = new URL(contents.loadURL.mock.calls[0]![0] as string).host;
    expect(h.tabs.targetOf(token)).toEqual({ authority: 'local', panelId: 'chat-1', artifactId: ARTIFACT });
    expect(h.tabs.pageOf(contents as never)).toMatchObject({ origin: `damocles-artifact://${token}`, target: { authority: 'local', panelId: 'chat-1', artifactId: ARTIFACT } });
    expect(views(h)[0]!.getVisible()).toBe(true);
    expect(contents.setZoomFactor).toHaveBeenLastCalledWith(1.25);
    expect(artifactOf(h)).toEqual({ artifactId: ARTIFACT, path: `/home/u/.damocles/artifacts/${ARTIFACT}/index.html`, status: 'ready', stateBytes: 42, grants: [] });
    expect(h.tabs.tabs()[0]!.title).toBe('Release\\u{202E} dashboard');
  });

  it('keeps at most MAX_LIVE_PAGE_VIEWS live views and rebuilds an evicted one when it shows again', async () => {
    const opened: string[] = [];
    for (let index = 0; index <= MAX_LIVE_PAGE_VIEWS; index++) opened.push((await shown(h, `${CHAT_ID}.page-${index}`)).tabId);
    expect(views(h)).toHaveLength(MAX_LIVE_PAGE_VIEWS);
    h.deps.editor.activateBrowserTab(opened[0]!, { showPane: true });
    expect(views(h)).toHaveLength(MAX_LIVE_PAGE_VIEWS);
  });

  it('opens at most MAX_ARTIFACT_TABS tabs in a chat, activates the open tab of an artifact again, and answers the tab\'s id', async () => {
    const ids = Array.from({ length: MAX_ARTIFACT_TABS + 1 }, (_, index) => h.tabs.open(local, `${CHAT_ID}.page-${index}`));
    expect(h.tabs.tabs()).toHaveLength(MAX_ARTIFACT_TABS);
    expect(ids).toEqual([...h.tabs.tabs().map((tab) => tab.id), undefined]);
    const first = h.tabs.tabs()[0]!.id;
    expect(h.tabs.open(local, `${CHAT_ID}.page-0`)).toBe(first);
    expect(h.tabs.tabs()).toHaveLength(MAX_ARTIFACT_TABS);
    expect(h.active).toBe(first);
  });

  it("persists a local chat's tabs and never a remote chat's", async () => {
    h.tabs.open(local, ARTIFACT);
    expect(h.saved).toEqual([['chat-1', [{ artifactId: ARTIFACT }]]]);
    h.tabs.chatSelected(remote);
    h.tabs.open(remote, ARTIFACT);
    expect(h.saved).toHaveLength(1);
    expect(h.tabs.tabs()[0]!.artifact).toMatchObject({ hostName: 'box' });
  });

  it('shows only the selected chat\'s tabs', async () => {
    h.tabs.open(local, ARTIFACT);
    h.tabs.chatSelected(remote);
    expect(h.tabs.tabs()).toEqual([]);
    h.tabs.chatSelected(local);
    expect(h.tabs.tabs()).toHaveLength(1);
  });

  it('keys each tab by its chat and artifact, which a restore keeps, and tells a closed tab from one of a chat it does not know', async () => {
    const key = chatTabKey('artifact', local.panelId, ARTIFACT);
    expect(h.tabs.holdsTabKey(key)).toBeUndefined();
    h.tabs.open(local, ARTIFACT);
    const tabId = h.tabs.tabs()[0]!.id;
    expect(h.tabs.orderKey(tabId)).toBe(key);
    expect(h.tabs.orderKey('unknown')).toBeUndefined();
    expect(h.tabs.holdsTabKey(key)).toBe(true);
    h.tabs.close(tabId);
    expect(h.tabs.holdsTabKey(key)).toBe(false);
    expect(h.tabs.holdsTabKey(chatTabKey('artifact', 'other-chat', ARTIFACT))).toBeUndefined();
    expect(h.tabs.holdsTabKey(chatTabKey('page', local.panelId, ARTIFACT))).toBeUndefined();
    h.tabs.restore(local, [{ artifactId: ARTIFACT }]);
    expect(h.tabs.orderKey(h.tabs.tabs()[0]!.id)).toBe(key);
  });
});

// index.ts's chatSelected tells the swap whether the chat's saved layout decided the editor pane.
describe('a chat\'s saved layout', () => {
  it('activates the tab a chat comes back to without showing the pane when its layout decided the pane', async () => {
    const activate = vi.spyOn(h.deps.editor, 'activateBrowserTab');
    await shown(h);
    activate.mockClear();
    h.tabs.chatSelected(remote);
    h.tabs.chatSelected(local, undefined, { layoutDecided: true });
    h.tabs.chatSelected(remote);
    h.tabs.chatSelected(local, undefined, { layoutDecided: false });
    expect(activate.mock.calls.map(([, options]) => options)).toEqual([{ showPane: false }, { showPane: true }]);
  });

  it('activates a reopened chat\'s tab without showing the pane when the layout of its selection decided the pane', async () => {
    h.tabs.chatSelected(remote);
    await shown(h, ARTIFACT, remote);
    h.tabs.chatClosed(remote, 'ssh:box\ntoken-1');
    const reopened: ArtifactChat = { panelId: 'chat-3', authority: 'ssh:box' };
    h.tabs.chatSelected(reopened, undefined, { layoutDecided: true });
    const activate = vi.spyOn(h.deps.editor, 'activateBrowserTab');
    h.tabs.reopened(reopened, 'ssh:box\ntoken-1');
    expect(activate.mock.calls).toEqual([[h.tabs.tabs()[0]!.id, { showPane: false }]]);
  });
});

describe('watch leases', () => {
  it('holds a lease while a tab is open, holds it again when the host reconnects, and lets go at close', async () => {
    h.tabs.chatSelected(remote);
    const { tabId } = await shown(h, ARTIFACT, remote);
    expect(h.leases).toEqual([[ARTIFACT, true]]);
    h.tabs.connectionChanged('ssh:box', false);
    expect(artifactOf(h).status).toBe('reconnecting');
    await flush();
    expect(artifactOf(h).lastFrameId).toEqual(expect.any(Number));
    expect(h.tabs.lastFrame(tabId)).toMatch(/^data:image\/jpeg;base64,/);
    h.tabs.connectionChanged('ssh:box', true);
    expect(h.leases).toEqual([[ARTIFACT, true], [ARTIFACT, true]]);
    h.tabs.close(tabId);
    expect(h.leases.at(-1)).toEqual([ARTIFACT, false]);
  });

  it('carries a remote chat\'s tabs into the view its restarted server reopens the chat in, which holds the watch and loads again', async () => {
    h.tabs.chatSelected(remote);
    await shown(h, ARTIFACT, remote);
    h.tabs.connectionChanged('ssh:box', false);
    expect(artifactOf(h).status).toBe('reconnecting');
    // the server restarted: main closes the chat's view keeping its state, and reopens the conversation in a new view
    h.tabs.chatClosed(remote, 'ssh:box\ntoken-1');
    expect(h.tabs.tabs()).toEqual([]);
    expect(views(h)).toHaveLength(0);
    // the closed view's tab is held until the conversation reopens, so the editor keeps its place
    expect(h.tabs.holdsTabKey(chatTabKey('artifact', remote.panelId, ARTIFACT))).toBe(true);
    expect(h.tabs.holdsTabKey(chatTabKey('artifact', remote.panelId, 'other.artifact'))).toBe(false);
    const reopened: ArtifactChat = { panelId: 'chat-3', authority: 'ssh:box' };
    h.tabs.chatSelected(reopened);
    h.tabs.connectionChanged('ssh:box', true);
    h.leases.length = 0;
    h.tabs.reopened(reopened, 'ssh:box\ntoken-1');
    expect(h.rekeyed).toEqual([[remote.panelId, reopened.panelId]]);
    expect(h.tabs.holdsTabKey(chatTabKey('artifact', remote.panelId, ARTIFACT))).toBeUndefined();
    expect(h.tabs.orderKey(h.tabs.tabs()[0]!.id)).toBe(chatTabKey('artifact', reopened.panelId, ARTIFACT));
    expect(h.tabs.tabs()).toHaveLength(1);
    expect(h.leases).toEqual([[ARTIFACT, true]]);
    await flush();
    const tabId = h.active!;
    expect(tabId).toBe(h.tabs.tabs()[0]!.id);
    h.tabs.setBounds({ tabId, bounds: { x: 300, y: 100, width: 640, height: 400 }, radius: 0, zoomFactor: 1 });
    views(h)[0]!.webContents.emit('did-finish-load');
    await flush();
    expect(artifactOf(h).status).toBe('ready');
    // a key reopens once
    h.tabs.reopened({ panelId: 'chat-4', authority: 'ssh:box' }, 'ssh:box\ntoken-1');
    expect(h.leases).toEqual([[ARTIFACT, true]]);
  });

  it('forgets the tabs kept for a chat that did not reopen, and every chat of a removed host', async () => {
    const keep = async (panelId: string, token: string): Promise<void> => {
      const chat: ArtifactChat = { panelId, authority: 'ssh:box' };
      h.tabs.chatSelected(chat);
      await shown(h, ARTIFACT, chat);
      h.tabs.chatClosed(chat, `ssh:box\n${token}`);
    };
    const reopens = (panelId: string, token: string): boolean => {
      const chat: ArtifactChat = { panelId, authority: 'ssh:box' };
      h.tabs.chatSelected(chat);
      h.tabs.reopened(chat, `ssh:box\n${token}`);
      const restored = h.tabs.tabs().length > 0;
      h.tabs.chatClosed(chat);
      return restored;
    };
    await keep('chat-2', 'token-1');
    await keep('chat-3', 'token-2');
    h.tabs.forgetKept('ssh:box', 'ssh:box\ntoken-1');
    h.tabs.forgetKept('other:host');
    expect(h.tabs.holdsTabKey(chatTabKey('artifact', 'chat-2', ARTIFACT))).toBeUndefined();
    expect(h.tabs.holdsTabKey(chatTabKey('artifact', 'chat-3', ARTIFACT))).toBe(true);
    expect([reopens('chat-4', 'token-1'), reopens('chat-5', 'token-2')]).toEqual([false, true]);
    await keep('chat-6', 'token-3');
    await keep('chat-7', 'token-4');
    h.tabs.forgetKept('ssh:box');
    expect([reopens('chat-8', 'token-3'), reopens('chat-9', 'token-4')]).toEqual([false, false]);
  });

  it('reloads a tab to ready when its host comes back on the same core, its view kept', async () => {
    h.tabs.chatSelected(remote);
    const { contents } = await shown(h, ARTIFACT, remote);
    h.leases.length = 0;
    h.tabs.connectionChanged('ssh:box', false);
    expect(views(h)[0]!.getVisible()).toBe(false);
    h.tabs.connectionChanged('ssh:box', true);
    expect(h.leases).toEqual([[ARTIFACT, true]]);
    // the fake's reload commits and finishes the page again
    await flush();
    expect(contents.reload).toHaveBeenCalledOnce();
    expect(artifactOf(h).status).toBe('ready');
    expect(views(h)[0]!.getVisible()).toBe(true);
  });

  it('shows the update-server card on a daemon without the artifacts feature, asking it nothing', async () => {
    h.support = 'updateServer';
    h.tabs.open(local, ARTIFACT);
    expect(artifactOf(h).status).toBe('updateServer');
    expect(h.leases).toEqual([]);
    await h.tabs.action({ tabId: h.active!, action: 'updateServer' });
    expect(h.deps.updateServer).toHaveBeenCalledWith('local');
  });
});

describe('page states', () => {
  it('reloads on a change, and shows removed when the artifact goes, building the page again when it comes back', async () => {
    const { contents } = await shown(h);
    h.tabs.artifactChanged('ssh:other', ARTIFACT, false);
    await flush();
    expect(contents.reload).not.toHaveBeenCalled();
    h.tabs.artifactChanged('local', ARTIFACT, false);
    await flush();
    expect(contents.reload).toHaveBeenCalledOnce();
    h.tabs.artifactChanged('local', ARTIFACT, true);
    expect(artifactOf(h).status).toBe('removed');
    expect(views(h)).toHaveLength(0);
    h.tabs.artifactChanged('local', ARTIFACT, false);
    await flush();
    expect(artifactOf(h).status).toBe('loading');
    expect(views(h)).toHaveLength(1);
  });

  it('shows stopped for a hung page and for a crashed one, and Reload or the next show builds it again', async () => {
    const { tabId, contents } = await shown(h);
    contents.emit('unresponsive');
    expect(artifactOf(h).status).toBe('stopped');
    expect(views(h)[0]!.getVisible()).toBe(false);
    await h.tabs.action({ tabId, action: 'reload' });
    // a looping page's renderer ends with its view, so it spends no more CPU
    expect((contents as unknown as { forcefullyCrashRenderer: ReturnType<typeof vi.fn> }).forcefullyCrashRenderer).toHaveBeenCalledOnce();
    await flush();
    expect(views(h)).toHaveLength(1);
    expect(views(h)[0]!.webContents).not.toBe(contents);
    const rebuilt = views(h)[0]!.webContents;
    rebuilt.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(artifactOf(h).status).toBe('stopped');
    expect(views(h)).toHaveLength(0);
    h.deps.editor.leaveBrowserTab();
    h.deps.editor.activateBrowserTab(tabId, { showPane: true });
    await flush();
    expect(views(h)).toHaveLength(1);
  });

  it("stops a page that closed itself (window.close destroys its WebContents), touches nothing of it after, and builds it again at its next show", async () => {
    const { tabId, contents } = await shown(h);
    contents.isDestroyed = () => true;
    contents.emit('destroyed');
    expect(artifactOf(h).status).toBe('stopped');
    expect(views(h)).toHaveLength(0);
    h.tabs.setBounds({ tabId, bounds: { x: 0, y: 0, width: 640, height: 400 }, radius: 0, zoomFactor: 1 });
    expect(h.tabs.focused()).toBe(false);
    h.tabs.artifactChanged('local', ARTIFACT, false);
    await flush();
    expect(contents.reload).not.toHaveBeenCalled();
    expect(contents.close).not.toHaveBeenCalled();
    expect(views(h)).toHaveLength(1);
    expect(views(h)[0]!.webContents).not.toBe(contents);
  });

  it('loads no view before the session proxy is set, and none when setting it failed', async () => {
    let setProxy!: () => void;
    h = setUp();
    Object.assign(h.deps, { sessionReady: () => new Promise<void>((resolve) => { setProxy = resolve; }) });
    h.tabs.chatSelected(local);
    h.tabs.open(local, ARTIFACT);
    await flush();
    const contents = views(h)[0]!.webContents;
    expect(contents.loadURL).not.toHaveBeenCalled();
    setProxy();
    await flush();
    expect(contents.loadURL).toHaveBeenCalledOnce();
    h = setUp();
    Object.assign(h.deps, { sessionReady: () => Promise.reject(new Error('proxy refused')) });
    h.tabs.chatSelected(local);
    h.tabs.open(local, ARTIFACT);
    await flush();
    expect(views(h)[0]!.webContents.loadURL).not.toHaveBeenCalled();
    expect(artifactOf(h).status).toBe('stopped');
  });

  it("logs a page load that failed, but not one its view's close cancelled", async () => {
    const logs: string[] = [];
    let setProxy!: () => void;
    const aborted = (): Error => Object.assign(new Error('ERR_ABORTED (-3) loading the artifact'), { errno: -3, code: 'ERR_ABORTED' });
    Object.assign(h.deps, { log: (line: string) => logs.push(line), sessionReady: () => new Promise<void>((resolve) => { setProxy = resolve; }) });
    const loads = (): string[] => logs.filter((line) => line.startsWith(`[artifacts] loading artifact`));
    h.tabs.open(local, ARTIFACT);
    await flush();
    vi.mocked(views(h)[0]!.webContents.loadURL).mockRejectedValueOnce(aborted());
    setProxy();
    await flush();
    expect(loads()).toEqual([`[artifacts] loading artifact ${ARTIFACT} (ERR_ABORTED)`]);
    h.tabs.close(h.active!);
    h.tabs.open(local, ARTIFACT);
    await flush();
    let cancel!: () => void;
    vi.mocked(views(h)[0]!.webContents.loadURL).mockImplementationOnce(() => new Promise((_resolve, reject) => (cancel = () => reject(aborted()))));
    setProxy();
    await flush();
    h.tabs.close(h.active!);
    cancel();
    await flush();
    expect(loads()).toHaveLength(1);
  });

  it("leaves a page's own link to a missing file on the scheme's Not found, and stops only a failing index.html", async () => {
    const { contents } = await shown(h);
    contents.followLink(contents.getURL().replace('index.html', 'missing.html'), 404);
    await flush();
    expect(artifactOf(h).status).toBe('ready');
  });

  it('shows removed for a page core no longer answers for, and stopped for one that fails to load', async () => {
    const { contents } = await shown(h);
    contents.emit('did-navigate', {}, contents.getURL(), 404);
    contents.emit('did-finish-load');
    await flush();
    expect(artifactOf(h).status).toBe('stopped');
    h.missing.add(ARTIFACT);
    h.tabs.artifactChanged('local', ARTIFACT, false);
    await flush();
    expect(artifactOf(h).status).toBe('removed');
  });

  it('sends one thumbnail after the first load, and closes every tab when the setting turns off', async () => {
    h.tabs.open(local, ARTIFACT);
    await flush();
    const contents = views(h)[0]!.webContents;
    vi.mocked(nativeImage.createFromBuffer).mockReturnValueOnce(presented('jpeg'));
    h.tabs.setBounds({ tabId: h.active!, bounds: { x: 300, y: 100, width: 640, height: 400 }, radius: 6, zoomFactor: 1 });
    contents.emit('did-finish-load');
    await flush();
    expect(h.thumbnails).toEqual([Buffer.from('jpeg')]);
    contents.reload();
    await flush();
    expect(h.thumbnails).toHaveLength(1);
    h.tabs.closeAll();
    expect(h.tabs.tabs()).toEqual([]);
    expect(h.saved.at(-1)).toEqual(['chat-1', []]);
    expect(h.leases.at(-1)).toEqual([ARTIFACT, false]);
  });

  it("sends a new thumbnail once a change to the artifact's files reloaded the shown page", async () => {
    h.tabs.open(local, ARTIFACT);
    await flush();
    const contents = views(h)[0]!.webContents;
    vi.mocked(nativeImage.createFromBuffer).mockReturnValueOnce(presented('v1')).mockReturnValueOnce(presented('v2'));
    h.tabs.setBounds({ tabId: h.active!, bounds: { x: 300, y: 100, width: 640, height: 400 }, radius: 6, zoomFactor: 1 });
    contents.emit('did-finish-load');
    await flush();
    h.tabs.artifactChanged('local', ARTIFACT, false);
    await flush();
    expect(contents.reload).toHaveBeenCalledOnce();
    expect(h.thumbnails).toEqual([Buffer.from('v1'), Buffer.from('v2')]);
  });

  it('takes the thumbnail from the first frame the compositor presents', async () => {
    h.tabs.open(local, ARTIFACT);
    await flush();
    const contents = views(h)[0]!.webContents;
    contents.presenting = false;
    vi.mocked(nativeImage.createFromBuffer).mockReturnValueOnce(presented('jpeg'));
    h.tabs.setBounds({ tabId: h.active!, bounds: { x: 300, y: 100, width: 640, height: 400 }, radius: 6, zoomFactor: 1 });
    contents.emit('did-finish-load');
    await flush();
    expect(h.thumbnails).toEqual([]);
    contents.present();
    await flush();
    expect(h.thumbnails).toEqual([Buffer.from('jpeg')]);
    expect(contents.debugger.isAttached()).toBe(false);
  });
});

describe('saved state', () => {
  const other: ArtifactChat = { panelId: 'chat-5', authority: 'local' };

  it("shows the artifact's saved state size on every open tab of it, read as a view loads and kept by each answer", async () => {
    await shown(h);
    expect(h.deps.stateKeys).toHaveBeenCalledWith(local, ARTIFACT);
    h.tabs.open(other, ARTIFACT);
    h.tabs.open(other, `${CHAT_ID}.another`);
    h.tabs.stateBytesChanged('local', ARTIFACT, 7);
    h.tabs.stateBytesChanged('ssh:box', ARTIFACT, 9);
    expect(artifactOf(h).stateBytes).toBe(7);
    h.tabs.chatSelected(other);
    expect(h.tabs.tabs().map((tab) => tab.artifact!.stateBytes)).toEqual([7, undefined]);
  });

  it('leaves the size absent, asking nothing, while the host serves no saved state, and says its server needs the update', async () => {
    h.stateSupported = false;
    await shown(h);
    expect(h.deps.stateKeys).not.toHaveBeenCalled();
    expect(artifactOf(h)).not.toHaveProperty('stateBytes');
    expect(artifactOf(h).stateUpdateServer).toBe(true);
    h.stateSupported = true;
    expect(artifactOf(h)).not.toHaveProperty('stateUpdateServer');
  });

  it('says nothing of saved state on a host whose server cannot show artifacts at all', () => {
    h.support = 'updateServer';
    h.stateSupported = false;
    h.tabs.open(local, ARTIFACT);
    expect(artifactOf(h)).not.toHaveProperty('stateUpdateServer');
  });

  it('forgets the size while its host is away, and learns it again only from a host that serves saved state', async () => {
    h.tabs.chatSelected(remote);
    await shown(h, ARTIFACT, remote);
    expect(artifactOf(h).stateBytes).toBe(42);
    h.tabs.connectionChanged('ssh:box', false);
    expect(artifactOf(h)).not.toHaveProperty('stateBytes');
    h.stateSupported = false;
    h.tabs.connectionChanged('ssh:box', true);
    await flush();
    expect(artifactOf(h)).not.toHaveProperty('stateBytes');
    h.tabs.connectionChanged('ssh:box', false);
    h.stateSupported = true;
    h.tabs.connectionChanged('ssh:box', true);
    await flush();
    expect(artifactOf(h).stateBytes).toBe(42);
  });

  it("closes the artifact's views before clearing its saved state, and loads them again only once the clear answered", async () => {
    const { tabId, contents } = await shown(h);
    let answer!: (value: { bytes: number }) => void;
    vi.mocked(h.deps.stateClear).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const clearing = h.tabs.action({ tabId, action: 'clearState' });
    expect(contents.close).toHaveBeenCalledOnce();
    expect(h.deps.stateClear).toHaveBeenCalledWith(local, ARTIFACT);
    expect(vi.mocked(contents.close).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(h.deps.stateClear).mock.invocationCallOrder[0]!);
    await flush();
    const rebuilt = views(h)[0]!.webContents;
    expect(rebuilt).not.toBe(contents);
    expect(rebuilt.loadURL).not.toHaveBeenCalled();
    answer({ bytes: 0 });
    await clearing;
    expect(artifactOf(h).stateBytes).toBe(0);
    await flush();
    expect(rebuilt.loadURL).toHaveBeenCalledOnce();
  });

  it('tells the user when the clear failed, and loads the page again all the same', async () => {
    const { tabId } = await shown(h);
    vi.mocked(h.deps.stateClear).mockRejectedValue(new Error('disk full'));
    await expect(h.tabs.action({ tabId, action: 'clearState' })).rejects.toThrow('disk full');
    expect(h.deps.clearStateFailed).toHaveBeenCalledOnce();
    await flush();
    expect(views(h)[0]!.webContents.loadURL).toHaveBeenCalledOnce();
    expect(artifactOf(h).stateBytes).toBe(42);
  });
});

describe("an artifact tab's More", () => {
  it("shows the gallery, attaches and deletes through the tab's host chat", async () => {
    const { tabId } = await shown(h);
    await h.tabs.action({ tabId, action: 'showGallery' });
    await h.tabs.action({ tabId, action: 'attach' });
    await h.tabs.action({ tabId, action: 'delete' });
    expect(h.deps.showGallery).toHaveBeenCalledWith(local);
    expect(h.deps.attach).toHaveBeenCalledWith(local, ARTIFACT);
    expect(h.deps.delete).toHaveBeenCalledWith(local, ARTIFACT);
  });
});

describe('export, Open in browser and the Imported badge', () => {
  const other: ArtifactChat = { panelId: 'chat-5', authority: 'local' };

  it('exports with what the tab knows and opens in the browser with its title, through the host chat', async () => {
    const { tabId } = await shown(h);
    h.tabs.stateBytesChanged('local', ARTIFACT, 7);
    await h.tabs.action({ tabId, action: 'export' });
    await h.tabs.action({ tabId, action: 'openInBrowser' });
    expect(h.deps.exportArtifact).toHaveBeenCalledWith(local, ARTIFACT, { stateBytes: 7 });
    expect(h.deps.openInBrowser).toHaveBeenCalledWith(local, ARTIFACT, 'Release\\u{202E} dashboard');
  });

  it("shows the Imported badge only from the artifact's facts", async () => {
    await shown(h);
    expect(artifactOf(h)).not.toHaveProperty('imported');
    (h.deps as { info: ArtifactTabsDeps['info'] }).info = async () => ({ title: 'Imported page', path: '/p/index.html', imported: true });
    h.tabs.artifactChanged('local', ARTIFACT, false);
    await flush();
    expect(artifactOf(h).imported).toBe(true);
  });

  it("revokes the artifact's browser URL when the window's last tab of it closes, in any chat, and at dispose", async () => {
    const { tabId } = await shown(h);
    h.tabs.open(other, ARTIFACT);
    h.tabs.close(tabId);
    expect(h.deps.revoke).not.toHaveBeenCalled();
    expect(h.tabs.holderOf('local', ARTIFACT)?.chat).toBe(other);
    h.tabs.chatClosed(other);
    expect(h.deps.revoke).toHaveBeenCalledWith('local', ARTIFACT);
    expect(h.tabs.holderOf('local', ARTIFACT)).toBeUndefined();
    h.tabs.open(local, ARTIFACT);
    h.tabs.open(other, ARTIFACT);
    h.tabs.dispose();
    expect(h.deps.revoke).toHaveBeenCalledTimes(3);
  });
});

describe('versions and Edit source', () => {
  beforeEach(() => {
    h.versionsSupported = true;
  });

  it('shows the latest version once the facts load, follows versionsChanged upward only, and forgets it when the artifact goes', async () => {
    await shown(h);
    expect(artifactOf(h).version).toBe(7);
    h.tabs.versionsChanged('local', ARTIFACT, 8);
    expect(artifactOf(h).version).toBe(8);
    h.tabs.versionsChanged('local', ARTIFACT, 3);
    h.tabs.versionsChanged('ssh:box', ARTIFACT, 20);
    expect(artifactOf(h).version).toBe(8);
    h.tabs.artifactChanged('local', ARTIFACT, true);
    expect(artifactOf(h).version).toBeUndefined();
  });

  it('shows no version while the host lacks the feature, and answers no history', async () => {
    h.versionsSupported = false;
    const { tabId } = await shown(h);
    expect(artifactOf(h)).not.toHaveProperty('version');
    expect(await h.tabs.historyOf(tabId)).toBeUndefined();
    expect(h.deps.history).not.toHaveBeenCalled();
    await expect(h.tabs.restoreVersion(tabId, 1)).rejects.toThrow('cannot restore');
  });

  it("answers the history through the tab's host chat, names a remote host, restores with the toast and prunes", async () => {
    const { tabId } = await shown(h);
    expect(await h.tabs.historyOf(tabId)).toMatchObject({ count: 2, bytes: 750_000, rows: [{ version: 7 }, { version: 6 }] });
    expect(await h.tabs.historyOf(tabId)).not.toHaveProperty('host');
    expect(await h.tabs.restoreVersion(tabId, 6)).toEqual({ version: 9, unrecorded: 8 });
    expect(h.deps.restore).toHaveBeenCalledWith(local, ARTIFACT, 6);
    expect(h.deps.restored).toHaveBeenCalledWith(6, 9);
    expect(artifactOf(h).version).toBe(9);
    vi.mocked(h.deps.restore).mockResolvedValueOnce('missing');
    expect(await h.tabs.restoreVersion(tabId, 2)).toBe('missing');
    expect(h.deps.restored).toHaveBeenCalledOnce();
    expect(await h.tabs.pruneVersions(tabId, 6)).toEqual({ deleted: 1, bytes: 500 });
    expect(h.deps.prune).toHaveBeenCalledWith(local, ARTIFACT, 6);
    await expect(h.tabs.historyOf('artifact-not-a-tab')).rejects.toThrow('Unknown artifact tab');
    h.tabs.chatSelected(remote);
    const remoteTab = (await shown(h, ARTIFACT, remote)).tabId;
    expect(await h.tabs.historyOf(remoteTab)).toMatchObject({ host: 'box' });
  });

  it("opens index.html for Edit source on the tab's authority", async () => {
    const { tabId } = await shown(h);
    await h.tabs.action({ tabId, action: 'editSource' });
    expect(h.deps.editSource).toHaveBeenCalledWith('local', `/home/u/.damocles/artifacts/${ARTIFACT}/index.html`);
  });

  it('shows a path with a hidden character escaped, and copies, edits and matches saves by the path as it is', async () => {
    const real = `/home/u\u200b/.damocles/artifacts/${ARTIFACT}/index.html`;
    (h.deps as { info: ArtifactTabsDeps['info'] }).info = async () => ({ title: 'Release dashboard', path: real });
    const { tabId } = await shown(h);
    expect(artifactOf(h).path).toBe(`/home/u\\u{200B}/.damocles/artifacts/${ARTIFACT}/index.html`);
    expect(h.tabs.tabs()[0]!.displayPath).toBe(artifactOf(h).path);
    await h.tabs.action({ tabId, action: 'copyPath' });
    expect(h.deps.copy).toHaveBeenCalledWith(real);
    await h.tabs.action({ tabId, action: 'editSource' });
    expect(h.deps.editSource).toHaveBeenCalledWith('local', real);
    h.versionsSupported = true;
    h.tabs.chatSelected(remote);
    h.tabs.saved('local', `/home/u\u200b/.damocles/artifacts/${ARTIFACT}/assets/app.js`);
    expect(vi.mocked(h.deps.userSaved).mock.calls).toEqual([[local, `/home/u\u200b/.damocles/artifacts/${ARTIFACT}/assets/app.js`]]);
  });

  it("cuts a long title between pieces, never leaving half of a surrogate pair", async () => {
    (h.deps as { info: ArtifactTabsDeps['info'] }).info = async () => ({ title: `a${'😀'.repeat(100)}`, path: '/p/index.html' });
    await shown(h);
    expect(h.tabs.tabs()[0]!.title).toBe(`a${'😀'.repeat(59)}`);
  });

  it("matches a save to its artifact's tab ignoring case only on the platform it was given", async () => {
    h.versionsSupported = true;
    const upper = `/HOME/U/.DAMOCLES/ARTIFACTS/${ARTIFACT.toUpperCase()}/ASSETS/APP.JS`;
    const linux = setUp();
    (linux.deps as { platform?: NodeJS.Platform }).platform = 'linux';
    linux.versionsSupported = true;
    linux.tabs.chatSelected(local);
    await shown(linux);
    linux.tabs.saved('local', upper);
    expect(linux.deps.userSaved).not.toHaveBeenCalled();
    await shown(h);
    h.tabs.saved('local', upper);
    expect(h.deps.userSaved).toHaveBeenCalledWith(local, upper);
  });

  it('sends a save under an open artifact to its host chat, else to the selected chat when the path is under .damocles/artifacts', async () => {
    await shown(h);
    h.tabs.saved('local', `/home/u/.damocles/artifacts/${ARTIFACT}/assets/app.js`);
    h.tabs.saved('local', '/home/u/project/notes.md');
    h.tabs.saved('ssh:box', `/home/u/.damocles/artifacts/${ARTIFACT}/index.html`);
    h.tabs.saved('local', '/home/u/.damocles/artifacts/other-chat.page/index.html');
    expect(vi.mocked(h.deps.userSaved).mock.calls).toEqual([
      [local, `/home/u/.damocles/artifacts/${ARTIFACT}/assets/app.js`],
      [local, '/home/u/.damocles/artifacts/other-chat.page/index.html'],
    ]);
  });
});

describe('errors the page throws after its first load', () => {
  const consoleError = (contents: FakeContents, message: string, level = 'error'): void => {
    contents.emit('console-message', { level, message });
  };

  it('holds only errors after the first load, through visibleText, at most 20 of 500, with a new id each time', async () => {
    h.tabs.open(local, ARTIFACT);
    await flush();
    const tabId = h.active!;
    h.tabs.setBounds({ tabId, bounds: { x: 300, y: 100, width: 640, height: 400 }, radius: 6, zoomFactor: 1 });
    const contents = views(h)[0]!.webContents;
    consoleError(contents, 'Uncaught ReferenceError: boot is not defined');
    expect(artifactOf(h).pageErrors).toBeUndefined();
    contents.emit('did-finish-load');
    await flush();
    consoleError(contents, 'a warning', 'warning');
    expect(artifactOf(h).pageErrors).toBeUndefined();
    consoleError(contents, 'Uncaught TypeError: x\u202e is null');
    const first = artifactOf(h).pageErrors!;
    expect(first.lines).toEqual(['Uncaught TypeError: x\\u{202E} is null']);
    consoleError(contents, 'y'.repeat(10_000));
    const second = artifactOf(h).pageErrors!;
    expect(second.id).not.toBe(first.id);
    expect(second.lines[1]).toBe('y'.repeat(500));
    for (let index = 0; index < 30; index++) consoleError(contents, `error ${index}`);
    expect(artifactOf(h).pageErrors!.lines).toHaveLength(20);
  });

  it("names a scheme 404's path and drops Chromium's line that names none", async () => {
    const { contents } = await shown(h);
    const token = new URL(contents.loadURL.mock.calls[0]![0] as string).host;
    consoleError(contents, 'Failed to load resource: the server responded with a status of 404 (Not Found)');
    h.tabs.missingAsset(new URL(`damocles-artifact://${token}/assets/chart.js`));
    h.tabs.missingAsset(new URL('damocles-artifact://0123456789abcdef0123456789abcdef/assets/other.js'));
    expect(artifactOf(h).pageErrors!.lines).toEqual(['Failed to load assets/chart.js: not found (404)']);
  });

  it('clears on Dismiss, and a later error opens the bar again', async () => {
    const { tabId, contents } = await shown(h);
    consoleError(contents, 'first');
    await h.tabs.action({ tabId, action: 'dismissErrors' });
    expect(artifactOf(h).pageErrors).toBeUndefined();
    consoleError(contents, 'second');
    expect(artifactOf(h).pageErrors!.lines).toEqual(['second']);
  });

  it('sends the lines to the host chat on Fix with agent and clears them; a refusal keeps them and is shown', async () => {
    const { tabId, contents } = await shown(h);
    consoleError(contents, 'Uncaught Error: boom');
    await h.tabs.action({ tabId, action: 'fixWithAgent' });
    expect(h.deps.fixWithAgent).toHaveBeenCalledWith(local, ARTIFACT, ['Uncaught Error: boom']);
    expect(artifactOf(h).pageErrors).toBeUndefined();
    consoleError(contents, 'again');
    const refused = { message: 'The chat cannot open this artifact.' };
    vi.mocked(h.deps.fixWithAgent).mockResolvedValueOnce({ refused });
    await h.tabs.action({ tabId, action: 'fixWithAgent' });
    expect(h.deps.fixRefused).toHaveBeenCalledWith(refused);
    expect(artifactOf(h).pageErrors!.lines).toEqual(['again']);
  });

  it('keeps an error that arrived while Fix with agent was sending', async () => {
    const { tabId, contents } = await shown(h);
    consoleError(contents, 'first');
    let answer = (): void => undefined;
    vi.mocked(h.deps.fixWithAgent).mockImplementationOnce(() => new Promise((resolve) => (answer = () => resolve({ sent: 'composer' }))));
    const sending = h.tabs.action({ tabId, action: 'fixWithAgent' });
    consoleError(contents, 'meanwhile');
    answer();
    await sending;
    expect(artifactOf(h).pageErrors!.lines).toEqual(['meanwhile']);
  });
});

describe('click grants', () => {
  const click = (contents: FakeContents, type = 'mouseUp', button = 'left'): void => {
    contents.emit('before-mouse-event', {}, { type, button, x: 5, y: 5, modifiers: [] });
  };
  const key = (contents: FakeContents, code: string, type = 'keyDown'): void => {
    contents.emit('before-input-event', {}, { type, code, key: code, shift: false, control: false, alt: false, meta: false, isComposing: false });
  };
  const take = (contents: FakeContents): boolean => h.tabs.pageOf(contents as never)!.takeGesture();

  it('grants one action per primary click or activation key in the shown page, and none for other input', async () => {
    const { contents } = await shown(h);
    expect(take(contents)).toBe(false);
    click(contents);
    expect(take(contents)).toBe(true);
    expect(take(contents)).toBe(false);
    for (const input of [() => click(contents, 'mouseDown'), () => click(contents, 'mouseUp', 'right'), () => key(contents, 'KeyA'), () => key(contents, 'Space')]) input();
    expect(take(contents)).toBe(false);
    key(contents, 'Enter');
    expect(take(contents)).toBe(true);
    key(contents, 'Space', 'keyUp');
    expect(take(contents)).toBe(true);
  });

  it('grants nothing while the view is hidden, and drops a grant on blur and on navigation', async () => {
    const { tabId, contents } = await shown(h);
    h.tabs.setBounds(undefined);
    click(contents);
    expect(take(contents)).toBe(false);
    h.tabs.setBounds({ tabId, bounds: { x: 300, y: 100, width: 640, height: 400 }, radius: 6, zoomFactor: 1 });
    click(contents);
    contents.emit('blur');
    expect(take(contents)).toBe(false);
    click(contents);
    contents.followLink(contents.getURL().replace('index.html', 'other.html'));
    await flush();
    expect(take(contents)).toBe(false);
  });
});

describe("the page's document", () => {
  it('aborts its signal when the view navigates, when its tab closes, and when its view is rebuilt', async () => {
    const { tabId, contents } = await shown(h);
    const first = h.tabs.pageOf(contents as never)!.document;
    contents.followLink(contents.getURL().replace('index.html', 'other.html'));
    await flush();
    expect(first.aborted).toBe(true);
    const second = h.tabs.pageOf(contents as never)!.document;
    expect(second.aborted).toBe(false);
    // a hash link stays in the document
    contents.followLink(`${contents.getURL()}#part`);
    await flush();
    expect(second.aborted).toBe(false);
    await h.tabs.action({ tabId, action: 'reload' });
    expect(second.aborted).toBe(true);
    const { tabId: other, contents: otherContents } = await shown(h, `${CHAT_ID}.other`);
    const third = h.tabs.pageOf(otherContents as never)!.document;
    h.tabs.close(other);
    expect(third.aborted).toBe(true);
  });
});

describe("a closing view's page calls", () => {
  type Handler = (event: unknown, raw: unknown) => Promise<ArtifactPageResult>;
  const state = { get: vi.fn(), set: vi.fn(), remove: vi.fn(), keys: vi.fn() };
  const actions = { sendToChat: vi.fn(), openFile: vi.fn(), model: vi.fn(), toolCall: vi.fn() };
  let handler: Handler;
  let logs: string[];
  beforeEach(() => {
    logs = [];
    state.set.mockReset().mockResolvedValue({ bytes: 12 });
    state.get.mockReset().mockResolvedValue({ json: '1' });
    for (const fn of Object.values(actions)) fn.mockReset();
    installArtifactBridge({
      ipcMain: { handle: (_channel: string, listener: Handler) => { handler = listener; } } as never,
      viewOf: (contents) => h.tabs.pageOf(contents),
      closingViewOf: (contents) => h.deps.closing.of(contents),
      stateSupported: () => true,
      state,
      stateBytes: () => undefined,
      actionsSupported: () => true,
      actions,
      modelCallSettled: () => undefined,
      liveDataSupported: () => true,
      toolCallSettled: () => undefined,
      render: (text) => text.message,
      log: (line) => logs.push(line),
    });
  });
  // the invoke of the page's main frame, as Electron names its sender
  const pageCall = (contents: FakeContents, op: string, args: readonly unknown[]): Promise<ArtifactPageResult> => {
    const url = new URL(contents.getURL());
    return handler({ sender: contents, senderFrame: { ...contents.mainFrame, detached: false, origin: `${url.protocol}//${url.host}` } }, { op, args });
  };

  const click = (contents: FakeContents): void => {
    contents.emit('before-mouse-event', {}, { type: 'mouseUp', button: 'left', x: 5, y: 5, modifiers: [] });
  };
  const acted = (): number => Object.values(actions).reduce((count, fn) => count + fn.mock.calls.length, 0);

  it("runs a closed tab's page's saved state calls and refuses its other calls until its webContents is destroyed", async () => {
    const { tabId, contents } = await shown(h);
    const token = new URL(contents.getURL()).host;
    click(contents);
    h.tabs.close(tabId);
    // no click, file or clipboard write is left to it
    expect(h.tabs.pageOf(contents as never)).toBeUndefined();
    expect(h.tabs.targetOf(token)).toBeUndefined();
    expect(await pageCall(contents, 'state.set', ['n', '1'])).toEqual({ ok: true });
    expect(state.set).toHaveBeenCalledWith({ authority: 'local', panelId: 'chat-1', artifactId: ARTIFACT }, 'n', '1');
    expect(await pageCall(contents, 'state.get', ['n'])).toEqual({ ok: true, value: '1' });
    for (const [op, args] of [['chat.send', ['hi']], ['openFile', ['a.ts', 1]], ['model.complete', ['p', null, null]], ['tools.call', ['ForgeIssues', '{}']]] as const) {
      expect(await pageCall(contents, op, args)).toEqual({ ok: false, error: 'unavailable' });
    }
    expect(acted()).toBe(0);
    contents.emit('destroyed');
    expect(h.deps.closing.of(contents as never)).toBeUndefined();
    expect(await pageCall(contents, 'state.set', ['n', '2'])).toEqual({ ok: false, error: 'unavailable' });
    expect(state.set).toHaveBeenCalledOnce();
    expect(logs).toEqual([expect.stringContaining('not a live artifact view')]);
  });

  it('keeps answering the pages of the views dispose() closes, a call in flight across it included, and cancels their model calls', async () => {
    const { contents } = await shown(h);
    let saved!: (answer: { bytes: number }) => void;
    state.set.mockReturnValueOnce(new Promise((resolve) => { saved = resolve; }));
    const saving = pageCall(contents, 'state.set', ['n', '1']);
    actions.model.mockImplementationOnce((_target: unknown, _request: unknown, signal: AbortSignal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    }));
    click(contents);
    const asking = pageCall(contents, 'model.complete', ['p', null, null]);
    await vi.waitFor(() => expect(actions.model).toHaveBeenCalledOnce());
    h.tabs.dispose();
    expect(await asking).toEqual({ ok: false, error: 'cancelled' });
    expect(await pageCall(contents, 'state.get', ['n'])).toEqual({ ok: true, value: '1' });
    saved({ bytes: 12 });
    expect(await saving).toEqual({ ok: true });
    contents.emit('destroyed');
    expect(await pageCall(contents, 'state.get', ['n'])).toEqual({ ok: false, error: 'unavailable' });
    expect(logs).toEqual([expect.stringContaining('not a live artifact view')]);
  });

  it("ends the saved state calls of the artifact's closing views before its saved state is cleared, and of no other artifact's", async () => {
    const { tabId: closedTab, contents: closed } = await shown(h);
    const { tabId: otherTab, contents: other } = await shown(h, `${CHAT_ID}.other`);
    h.tabs.close(closedTab);
    h.tabs.close(otherTab);
    const { tabId, contents } = await shown(h);
    let atClear: ArtifactPageResult[] = [];
    vi.mocked(h.deps.stateClear).mockImplementationOnce(async () => {
      atClear = await Promise.all([closed, contents].map((page) => pageCall(page, 'state.set', ['n', '1'])));
      return { bytes: 0 };
    });
    await h.tabs.action({ tabId, action: 'clearState' });
    expect(atClear).toEqual([{ ok: false, error: 'unavailable' }, { ok: false, error: 'unavailable' }]);
    expect(state.set).not.toHaveBeenCalled();
    expect(await pageCall(other, 'state.set', ['n', '1'])).toEqual({ ok: true });
  });

  it('leaves nothing closing for a page that closed itself, whose calls then come from an unknown sender', async () => {
    const { contents } = await shown(h);
    contents.emit('destroyed');
    expect(h.deps.closing.of(contents as never)).toBeUndefined();
    expect(await pageCall(contents, 'state.get', ['n'])).toEqual({ ok: false, error: 'unavailable' });
    expect(state.get).not.toHaveBeenCalled();
    expect(logs).toEqual([expect.stringContaining('not a live artifact view')]);
  });
});

describe('access asks', () => {
  it("hides the asking page behind its last frame, takes no click meanwhile, answers through the host chat and clears on close", async () => {
    const { tabId, contents } = await shown(h);
    const view = views(h)[0]!;
    contents.emit('before-mouse-event', {}, { type: 'mouseUp', button: 'left', x: 1, y: 1, modifiers: [] });
    expect(h.tabs.accessRequested(contents as never, 'artifactaccess-1', { access: { kind: 'model' } })).toBe(true);
    // the click before the ask is spent, and the page is taken off the screen once its frame is kept
    expect(h.tabs.pageOf(contents as never)!.takeGesture()).toBe(false);
    await flush();
    expect(artifactOf(h).accessAsk).toEqual({ id: expect.any(Number), access: { kind: 'model' } });
    expect(artifactOf(h).lastFrameId).toEqual(expect.any(Number));
    expect(h.tabs.lastFrame(tabId)).toMatch(/^data:image\/jpeg;base64,/);
    expect(view.getVisible()).toBe(false);
    contents.emit('before-mouse-event', {}, { type: 'mouseUp', button: 'left', x: 1, y: 1, modifiers: [] });
    expect(h.tabs.pageOf(contents as never)!.takeGesture()).toBe(false);
    const askId = artifactOf(h).accessAsk!.id;
    // an Allow within 500 ms of the bar, as the second click of the page's own double-click, counts for nothing
    h.clock += 499;
    await h.tabs.action({ tabId, action: 'allowAccess', askId });
    expect(h.deps.accessAnswer).not.toHaveBeenCalled();
    expect(artifactOf(h).accessAsk).toBeDefined();
    h.clock += 1;
    await h.tabs.action({ tabId, action: 'allowAccess', askId });
    expect(h.deps.accessAnswer).toHaveBeenCalledWith(local, 'artifactaccess-1', true);
    h.grants = [{ kind: 'model' }];
    h.tabs.accessClosed('local', ARTIFACT, 'artifactaccess-1');
    await flush();
    expect(artifactOf(h).accessAsk).toBeUndefined();
    expect(artifactOf(h).lastFrameId).toBeUndefined();
    expect(artifactOf(h).grants).toEqual([{ kind: 'model' }]);
    expect(view.getVisible()).toBe(true);
  });

  it('lets a page that asks as it loads show first, then hides it behind a frame it presented after the ask', async () => {
    h.tabs.open(local, ARTIFACT);
    await flush();
    const tabId = h.active!;
    h.tabs.setBounds({ tabId, bounds: { x: 300, y: 100, width: 640, height: 400 }, radius: 6, zoomFactor: 1 });
    const view = views(h)[0]!;
    const contents = view.webContents;
    expect(view.getVisible()).toBe(false);
    expect(h.tabs.accessRequested(contents as never, 'artifactaccess-8', { access: { kind: 'model' } })).toBe(true);
    await flush();
    expect(artifactOf(h).accessAsk).toBeUndefined();
    expect(contents.debugger.sendCommand).not.toHaveBeenCalled();
    contents.emit('did-finish-load');
    await flush();
    expect(contents.debugger.sendCommand).toHaveBeenCalledWith('Page.startScreencast', expect.anything());
    expect(artifactOf(h)).toMatchObject({ status: 'ready', accessAsk: { access: { kind: 'model' } }, lastFrameId: expect.any(Number) });
    expect(h.tabs.lastFrame(tabId)).toMatch(/^data:image\/jpeg;base64,/);
    expect(view.getVisible()).toBe(false);
    expect(contents.debugger.isAttached()).toBe(false);
  });

  // while the GPU process restarts the view has no presented surface, so a single copy fails with "Unable to capture screenshot"
  it('waits for the compositor to present a frame when it has none as the ask shows, and hides the page behind it', async () => {
    const { tabId, contents } = await shown(h);
    contents.presenting = false;
    h.tabs.accessRequested(contents as never, 'artifactaccess-10', { access: { kind: 'model' } });
    await flush();
    expect(artifactOf(h).accessAsk).toBeUndefined();
    expect(views(h)[0]!.getVisible()).toBe(true);
    contents.present();
    await flush();
    expect(artifactOf(h)).toMatchObject({ accessAsk: { access: { kind: 'model' } }, lastFrameId: expect.any(Number) });
    expect(h.tabs.lastFrame(tabId)).toMatch(/^data:image\/jpeg;base64,/);
    expect(views(h)[0]!.getVisible()).toBe(false);
    expect(contents.debugger.isAttached()).toBe(false);
    expect(contents.debugger.listenerCount('message')).toBe(0);
  });

  it('shows the bar with no frame when the page presents none in time, and ends the capture', async () => {
    (h.deps as { frameMs?: number }).frameMs = 5;
    const { tabId, contents } = await shown(h);
    contents.presenting = false;
    h.tabs.accessRequested(contents as never, 'artifactaccess-9', { access: { kind: 'model' } });
    await vi.waitFor(() => expect(artifactOf(h).accessAsk).toBeDefined());
    expect(artifactOf(h).lastFrameId).toBeUndefined();
    expect(h.tabs.lastFrame(tabId)).toBeNull();
    expect(views(h)[0]!.getVisible()).toBe(false);
    expect(contents.debugger.isAttached()).toBe(false);
    expect(contents.debugger.listenerCount('message')).toBe(0);
  });

  it('shows the bar with no frame when the page goes during the capture, and stops listening to its debugger', async () => {
    const { tabId, contents } = await shown(h);
    contents.presenting = false;
    h.tabs.accessRequested(contents as never, 'artifactaccess-11', { access: { kind: 'model' } });
    await flush();
    contents.debugger.emit('detach', {}, 'target closed');
    await flush();
    expect(artifactOf(h).accessAsk).toBeDefined();
    expect(h.tabs.lastFrame(tabId)).toBeNull();
    expect(contents.debugger.isAttached()).toBe(false);
    expect(contents.debugger.listenerCount('message')).toBe(0);
    expect(contents.debugger.listenerCount('detach')).toBe(0);
  });

  it('shows no ask for a page no tab holds, ignores an answer with no ask, and clears an ask when its call settles', async () => {
    const { tabId, contents } = await shown(h);
    expect(h.tabs.accessRequested({ id: 999 } as never, 'artifactaccess-2', { access: { kind: 'model' } })).toBe(false);
    await h.tabs.action({ tabId, action: 'denyAccess', askId: 1 });
    expect(h.deps.accessAnswer).not.toHaveBeenCalled();
    h.tabs.accessRequested(contents as never, 'artifactaccess-3', { access: { kind: 'model' } });
    await flush();
    await h.tabs.action({ tabId, action: 'denyAccess', askId: artifactOf(h).accessAsk!.id });
    expect(h.deps.accessAnswer).toHaveBeenCalledWith(local, 'artifactaccess-3', false);
    h.tabs.modelCallSettled(contents as never);
    expect(artifactOf(h).accessAsk).toBeUndefined();
    expect(views(h)[0]!.getVisible()).toBe(true);
  });

  it('answers only the ask the clicked bar showed, never the one that replaced it', async () => {
    const { tabId, contents } = await shown(h);
    h.tabs.accessRequested(contents as never, 'artifactaccess-6', { access: { kind: 'model' } });
    await flush();
    const first = artifactOf(h).accessAsk!.id;
    h.tabs.accessRequested(contents as never, 'artifactaccess-7', { access: { kind: 'tool', name: 'ForgeIssues' }, forge: 'github' }, 'call-1');
    await flush();
    h.clock += 1000;
    await h.tabs.action({ tabId, action: 'denyAccess', askId: first });
    await h.tabs.action({ tabId, action: 'allowAccess', askId: first });
    expect(h.deps.accessAnswer).not.toHaveBeenCalled();
    await h.tabs.action({ tabId, action: 'allowAccess', askId: artifactOf(h).accessAsk!.id });
    expect(h.deps.accessAnswer).toHaveBeenCalledExactlyOnceWith(local, 'artifactaccess-7', true);
  });

  it("shows a tool call's ask with its host and every-call flag, which only that call's settling or a model call's leaves alone", async () => {
    const { contents } = await shown(h);
    const forgeAsk = { access: { kind: 'tool', name: 'ForgeIssues' }, forge: 'github', everyCall: true } as const;
    expect(h.tabs.accessRequested(contents as never, 'artifactaccess-4', forgeAsk, 'call-1')).toBe(true);
    await flush();
    expect(artifactOf(h).accessAsk).toEqual({ id: expect.any(Number), ...forgeAsk });
    h.tabs.modelCallSettled(contents as never);
    h.tabs.toolCallSettled(contents as never, 'call-2');
    expect(artifactOf(h).accessAsk).toMatchObject({ access: { name: 'ForgeIssues' } });
    h.tabs.toolCallSettled(contents as never, 'call-1');
    expect(artifactOf(h).accessAsk).toBeUndefined();
    h.tabs.accessRequested(contents as never, 'artifactaccess-5', { access: { kind: 'tool', name: 'search_issues', server: 'linear' } }, 'call-3');
    await flush();
    expect(artifactOf(h).accessAsk).toEqual({ id: expect.any(Number), access: { kind: 'tool', name: 'search_issues', server: 'linear' } });
    h.tabs.accessClosed('local', ARTIFACT, 'artifactaccess-5');
    expect(artifactOf(h).accessAsk).toBeUndefined();
  });

  it('lists the grants, resets them through the host chat and reads them again, and lists none on a host without the feature', async () => {
    h.grants = [{ kind: 'model' }];
    const { tabId } = await shown(h);
    expect(artifactOf(h).grants).toEqual([{ kind: 'model' }]);
    await h.tabs.action({ tabId, action: 'resetAccess' });
    await flush();
    expect(h.deps.accessReset).toHaveBeenCalledWith(local, ARTIFACT);
    expect(artifactOf(h).grants).toEqual([]);
    h.tabs.close(tabId);
    h.actionsSupported = false;
    await shown(h);
    expect(artifactOf(h).grants).toBeUndefined();
  });
});

describe('the imported notice', () => {
  it("shows on an imported artifact's tab until Got it, which main keeps per artifact", async () => {
    (h.deps as { info: ArtifactTabsDeps['info'] }).info = async () => ({ title: 'Imported', path: `/home/u/.damocles/artifacts/${ARTIFACT}/index.html`, imported: true });
    const { tabId } = await shown(h);
    expect(artifactOf(h).importedNotice).toBe(true);
    await h.tabs.action({ tabId, action: 'dismissImportedNotice' });
    expect(h.deps.dismissImportedNotice).toHaveBeenCalledWith('local', ARTIFACT);
    expect(artifactOf(h).importedNotice).toBeUndefined();
    expect(artifactOf(h).imported).toBe(true);
  });
});

describe('thumbnailJpeg', () => {
  type Image = Parameters<typeof thumbnailJpeg>[0];
  // a JPEG of each quality, 80, 60 then 40, is as many bytes as `sizes` names
  const image = (width: number, height: number, sizes: number[]): Image => ({
    isEmpty: () => width === 0,
    getSize: () => ({ width, height }),
    resize: vi.fn((size: { width?: number; height?: number }) => image(size.width ?? 0, size.height ?? 0, sizes)),
    toJPEG: (quality: number) => Buffer.alloc(sizes[[80, 60, 40].indexOf(quality)] ?? 0),
  }) as unknown as Image;

  it('fits the capture within 480 × 300 px and 64 KiB, lowering the quality before it gives up', () => {
    const wide = image(1600, 400, [10]);
    thumbnailJpeg(wide);
    expect(wide.resize).toHaveBeenCalledWith({ width: 480, height: 120, quality: 'good' });
    expect(thumbnailJpeg(image(400, 200, [70_000, 60_000]))).toHaveLength(60_000);
    expect(thumbnailJpeg(image(400, 200, [70_000, 70_000, 70_000]))).toBeUndefined();
    expect(thumbnailJpeg(image(0, 0, [10]))).toBeUndefined();
  });
});
