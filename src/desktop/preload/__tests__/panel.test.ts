import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PANEL_CHANNELS } from '../panel-channels';

const H = vi.hoisted(() => ({
  exposed: undefined as undefined | {
    getState(): unknown;
    setState(next: unknown): void;
    onMessage(listener: (message: unknown) => void): () => void;
    getHost(): { name: string } | undefined;
    onHost(listener: (host: { name: string }) => void): () => void;
    pathsForFiles(files: ArrayLike<File>): string[];
    importBundle(path?: string): void;
    exportArtifact(artifactId: string): void;
    exportDesign(designId: string): void;
  },
  handlers: new Map<string, (event: unknown, payload: unknown) => void>(),
  initAnswers: [] as unknown[],
  invokeAnswers: new Map<string, unknown>(),
  sent: [] as Array<[string, unknown]>,
  // the disk path Electron knows for a File the OS handed the page
  diskPaths: new WeakMap<object, string>(),
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (_key: string, api: typeof H.exposed) => { H.exposed = api; } },
  ipcRenderer: {
    sendSync: () => H.initAnswers.shift(),
    send: (channel: string, payload: unknown) => H.sent.push([channel, payload]),
    invoke: (channel: string, payload: unknown) => {
      H.sent.push([channel, payload]);
      return Promise.resolve(H.invokeAnswers.get(channel));
    },
    on: (channel: string, handler: (event: unknown, payload: unknown) => void) => {
      H.handlers.set(channel, handler);
    },
  },
  webUtils: { getPathForFile: (file: File) => H.diskPaths.get(file) ?? '' },
}));

// The preload runs in a page; only the listener registration touches the document here.
vi.stubGlobal('document', { addEventListener: () => undefined });
vi.mock('../apply-theme', () => ({ applyHostTheme: () => undefined }));

beforeEach(() => {
  H.initAnswers.length = 0;
  H.sent.length = 0;
});

describe('panel preload', () => {
  it('answers no state while main refuses the frame, then hydrates on a later call', async () => {
    await import('../panel');
    const bridge = H.exposed!;

    H.initAnswers.push(null);
    expect(bridge.getState()).toBeUndefined();

    H.initAnswers.push({ state: { sessionId: 's1' }, theme: { kind: 'dark', css: '', reducedMotion: false } });
    expect(bridge.getState()).toEqual({ sessionId: 's1' });
    bridge.setState({ sessionId: 's2' });
    expect(bridge.getState()).toEqual({ sessionId: 's2' });
    expect(H.sent).toEqual([['damocles:panel:set-state', { sessionId: 's2' }]]);
  });

  it('tells a page that read no host before main answered its init the host once main does, and listens on no channel without a sender', async () => {
    vi.resetModules();
    await import('../panel');
    const bridge = H.exposed!;
    const heard: string[] = [];
    bridge.onHost((host) => heard.push(host.name));
    H.initAnswers.push(null);
    expect(bridge.getHost()).toBeUndefined();
    H.initAnswers.push({ state: null, theme: { kind: 'dark', css: '', reducedMotion: false }, host: { hostId: 'h1', name: 'prod-1', computer: 'laptop' } });
    expect(bridge.getState()).toBeNull();
    expect(heard).toEqual(['prod-1']);
    expect(bridge.getHost()).toEqual({ hostId: 'h1', name: 'prod-1', computer: 'laptop' });
    expect([...H.handlers.keys()].sort()).toEqual([PANEL_CHANNELS.message, PANEL_CHANNELS.theme, PANEL_CHANNELS.host, PANEL_CHANNELS.connection, PANEL_CHANNELS.hostNames, PANEL_CHANNELS.star, PANEL_CHANNELS.draftStatus].sort());
  });

  it('takes a renamed host main pushes, telling the page, and reads the offline transcript flag from the init', async () => {
    vi.resetModules();
    await import('../panel');
    const bridge = H.exposed! as NonNullable<typeof H.exposed> & { getOffline(): unknown };
    const heard: string[] = [];
    bridge.onHost((host) => heard.push(host.name));
    H.initAnswers.push({ state: null, theme: { kind: 'dark', css: '', reducedMotion: false }, host: { hostId: 'h1', name: 'prod-1', computer: 'laptop' }, offline: { hostId: 'h1', hostName: 'prod-1' } });
    expect(bridge.getOffline()).toEqual({ hostId: 'h1', hostName: 'prod-1' });
    H.handlers.get(PANEL_CHANNELS.host)!({}, { hostId: 'h1', name: 'billing-prod', color: 'danger', computer: 'laptop' });
    expect(heard).toEqual(['prod-1', 'billing-prod']);
    expect(bridge.getHost()).toEqual({ hostId: 'h1', name: 'billing-prod', color: 'danger', computer: 'laptop' });
  });

  it('reads a remote chat\'s connection from the init, follows main\'s pushes and sends a chip\'s Cancel with only its action and id', async () => {
    vi.resetModules();
    await import('../panel');
    const bridge = H.exposed! as NonNullable<typeof H.exposed> & { getConnection(): unknown; onConnection(listener: (connection: unknown) => void): () => void; queueAction(action: unknown): void };
    const heard: unknown[] = [];
    bridge.onConnection((connection) => heard.push(connection));
    const away = { state: { phase: 'waiting', since: 1, retryAt: 2 }, queued: [{ id: 'q1', text: 'hi', imageCount: 0, status: 'queued' }] };
    H.initAnswers.push({ state: null, theme: { kind: 'dark', css: '', reducedMotion: false }, connection: away });
    expect(bridge.getConnection()).toEqual(away);
    const back = { state: { phase: 'connected' }, queued: [] };
    H.handlers.get(PANEL_CHANNELS.connection)!({}, back);
    expect(heard).toEqual([away, back]);
    expect(bridge.getConnection()).toEqual(back);
    bridge.queueAction({ action: 'cancel', id: 'q1', extra: 'dropped' });
    expect(H.sent).toEqual([[PANEL_CHANNELS.queueAction, { action: 'cancel', id: 'q1' }]]);
  });

  it('gives a page of this computer\'s core the saved hosts\' names from its init, and each new map main sends', async () => {
    vi.resetModules();
    await import('../panel');
    const bridge = H.exposed! as NonNullable<typeof H.exposed> & { getHostNames(): unknown; onHostNames(listener: (names: unknown) => void): () => void };
    const heard: unknown[] = [];
    bridge.onHostNames((names) => heard.push(names));
    const first = { h1: { name: 'prod-1', color: 'danger' } };
    H.initAnswers.push({ state: null, theme: { kind: 'dark', css: '', reducedMotion: false }, hostNames: first });
    expect(bridge.getHostNames()).toEqual(first);
    const renamed = { h1: { name: 'billing-prod', color: 'danger' } };
    H.handlers.get(PANEL_CHANNELS.hostNames)!({}, renamed);
    expect(heard).toEqual([first, renamed]);
    expect(bridge.getHostNames()).toEqual(renamed);
  });

  // The init read inside onStar's first call hydrates, which tells every listener: read before subscribing, it tells this one once.
  it('gives a page the init star exactly once, each star main pushes, nothing once unsubscribed, and toggles with no payload', async () => {
    vi.resetModules();
    await import('../panel');
    const bridge = H.exposed! as NonNullable<typeof H.exposed> & { onStar(listener: (star: unknown) => void): () => void; toggleStar(): void };
    const heard: unknown[] = [];
    H.initAnswers.push({ state: null, theme: { kind: 'dark', css: '', reducedMotion: false }, star: { starred: false } });
    const stop = bridge.onStar((star) => heard.push(star));
    expect(heard).toEqual([{ starred: false }]);
    const later: unknown[] = [];
    const stopLater = bridge.onStar((star) => later.push(star));
    expect(later).toEqual([{ starred: false }]);

    const push = H.handlers.get(PANEL_CHANNELS.star)!;
    push({}, { starred: true });
    push({}, null);
    expect(heard).toEqual([{ starred: false }, { starred: true }, null]);
    stop();
    push({}, { starred: false });
    expect(heard).toHaveLength(3);
    expect(later).toEqual([{ starred: false }, { starred: true }, null, { starred: false }]);
    stopLater();

    bridge.toggleStar();
    expect(H.sent).toEqual([[PANEL_CHANNELS.toggleStar, undefined]]);
  });

  it('sends a draft part on its own channel, reads a draft by the conversation it names, and tells a draft status listener until it unsubscribes', async () => {
    vi.resetModules();
    await import('../panel');
    const record = { text: 'kept', images: [], elements: [] };
    H.invokeAnswers.set(PANEL_CHANNELS.readDraft, record);
    const bridge = H.exposed! as NonNullable<typeof H.exposed> & {
      saveDraft(part: unknown): void;
      readDraft(sessionId: string | null): Promise<unknown>;
      onDraftStatus(listener: (status: unknown) => void): () => void;
    };
    const part = { kind: 'text', sessionId: null, text: 'half a thought' };
    bridge.saveDraft(part);
    await expect(bridge.readDraft('s1')).resolves.toEqual(record);
    H.invokeAnswers.clear();
    expect(H.sent).toEqual([[PANEL_CHANNELS.draft, part], [PANEL_CHANNELS.readDraft, { sessionId: 's1' }]]);
    const heard: unknown[] = [];
    const stop = bridge.onDraftStatus((status) => heard.push(status));
    const push = H.handlers.get(PANEL_CHANNELS.draftStatus)!;
    push({}, { tooLarge: true });
    stop();
    push({}, { tooLarge: false });
    expect(heard).toEqual([{ tooLarge: true }]);
  });

  it("sends the banner's Reconnect or Sign in to main on its own channel", async () => {
    vi.resetModules();
    await import('../panel');
    const bridge = H.exposed! as NonNullable<typeof H.exposed> & { hostAction(action: string): void };
    bridge.hostAction('reconnect');
    bridge.hostAction('signIn');
    expect(H.sent).toEqual([[PANEL_CHANNELS.hostAction, 'reconnect'], [PANEL_CHANNELS.hostAction, 'signIn']]);
  });

  it("asks main to connect a host by id on its own channel, the id as a string, and hands the page the attempt's outcome", async () => {
    vi.resetModules();
    await import('../panel');
    const outcome = { ok: false, failure: { code: 'refused', params: {} } };
    H.invokeAnswers.set(PANEL_CHANNELS.connectHost, outcome);
    const bridge = H.exposed! as NonNullable<typeof H.exposed> & { connectHost(hostId: unknown): Promise<unknown> };
    await expect(bridge.connectHost('h1')).resolves.toEqual(outcome);
    await bridge.connectHost({ toString: () => 'h2' });
    H.invokeAnswers.clear();
    expect(H.sent).toEqual([[PANEL_CHANNELS.connectHost, { hostId: 'h1' }], [PANEL_CHANNELS.connectHost, { hostId: 'h2' }]]);
  });

  it('hands the page each host message, drops text that is not JSON and says so in the page console', async () => {
    await import('../panel');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const received: unknown[] = [];
    H.exposed!.onMessage((message) => received.push(message));
    const deliver = H.handlers.get(PANEL_CHANNELS.message)!;
    expect(() => deliver({}, '{"type":"partial"')).not.toThrow();
    deliver({}, '{"type":"ready"}');
    const frame = { type: 'frame', data: new Uint8Array([1]) };
    deliver({}, frame);
    expect(received).toEqual([{ type: 'ready' }, frame]);
    expect(warn).toHaveBeenCalledWith('[damocles] dropped a host message that is not JSON');
    warn.mockRestore();
  });

  it('acknowledges a theme two frames after it applied, holding one wait at most while the view draws no frame', async () => {
    vi.resetModules();
    const frames: Array<() => void> = [];
    vi.stubGlobal('requestAnimationFrame', (callback: () => void) => frames.push(callback));
    vi.stubGlobal('document', { addEventListener: () => undefined, body: {}, fonts: { ready: Promise.resolve() } });
    const drawFrames = async (): Promise<void> => {
      for (let i = 0; i < 4; i += 1) {
        await Promise.resolve();
        for (const frame of frames.splice(0)) frame();
      }
      await Promise.resolve();
    };
    try {
      await import('../panel');
      H.initAnswers.push({ state: null, theme: { kind: 'dark', css: '', reducedMotion: false, revision: 1 } });
      expect(H.exposed!.getState()).toBeNull();
      const theme = H.handlers.get(PANEL_CHANNELS.theme)!;
      const acks = (): unknown[] => H.sent.filter(([channel]) => channel === PANEL_CHANNELS.themeApplied).map(([, revision]) => revision);
      theme({}, { kind: 'dark', css: 'a', reducedMotion: false, revision: 2 });
      await Promise.resolve();
      expect(acks()).toEqual([]);
      await drawFrames();
      expect(acks()).toEqual([2]);

      // a hidden view: three themes land and no frame is drawn
      for (const revision of [3, 4, 5]) theme({}, { kind: 'dark', css: String(revision), reducedMotion: false, revision });
      await Promise.resolve();
      await Promise.resolve();
      expect(frames).toHaveLength(1);
      await drawFrames();
      await drawFrames();
      expect(acks()).toEqual([2, 5]);
    } finally {
      vi.unstubAllGlobals();
      vi.stubGlobal('document', { addEventListener: () => undefined });
    }
  });
});

describe("the chat page's bundle calls", () => {
  it("answers each dropped File's disk path, '' for one with none or anything else, and sends import and export as exact payloads", async () => {
    await import('../panel');
    const bridge = H.exposed!;
    const dropped = new File(['x'], 'a.damocles-artifact');
    H.diskPaths.set(dropped, '/home/me/a.damocles-artifact');
    expect(bridge.pathsForFiles([dropped, new File(['x'], 'made.damocles-artifact'), { name: 'forged', path: '/etc/passwd' } as unknown as File])).toEqual(['/home/me/a.damocles-artifact', '', '']);
    bridge.importBundle();
    bridge.importBundle('/home/me/a.damocles-artifact');
    bridge.exportArtifact('0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.release-dashboard');
    bridge.exportDesign('0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.design');
    expect(H.sent).toEqual([
      [PANEL_CHANNELS.artifactImport, {}],
      [PANEL_CHANNELS.artifactImport, { path: '/home/me/a.damocles-artifact' }],
      [PANEL_CHANNELS.artifactExport, { artifactId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.release-dashboard' }],
      [PANEL_CHANNELS.designExport, { designId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.design' }],
    ]);
  });
});
