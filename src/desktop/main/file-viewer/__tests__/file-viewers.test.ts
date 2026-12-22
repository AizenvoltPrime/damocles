import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

vi.mock('electron', async () => (await import('../../__tests__/fake-views-electron')).fakeViewsElectron());

import { WebContentsView, type WebContents } from 'electron';
import { MAX_FILE_READS_IN_FLIGHT, VIEWER_COMMAND_CHANNEL, type PdfReport, type ViewerFormat, type ViewerReport } from '../../../../shared/file-viewer-api';
import { authorityKeyOfProject, projectKeyOf } from '../../../../shared/project-location';
import { fakeWindow, WILL_ENTER_FULL_SCREEN, type FakeView } from '../../__tests__/fake-views-electron';
import type { Document, DocumentChange, Location, ViewerDocument, ViewerRangeRead } from '../../documents/document-service';
import type { MessageQuestion } from '../../message-dialog';
import type { MainToPrintHost, PrintHostToMain } from '../../print/print-host-protocol';
import type { PrintHostChild } from '../../print/print-host-start';
import { FileViewers, MAX_LIVE_VIEWER_VIEWS, type FileViewersDeps } from '../file-viewers';
import { FILE_CHUNK_BYTES } from '../viewer-page';
import type { ViewerSessionDeps } from '../viewer-session';

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const REPORT: ViewerReport = { state: 'ready', media: 'video', width: 1920, height: 1080, durationMs: 141_000, playing: false, pictureInPicture: false, fullscreen: false };
const CARD = { x: 300, y: 100, width: 640, height: 360 };
const REMOTE_KEY = projectKeyOf({ kind: 'ssh', hostId: 'box' }, '/srv');

function pdf(id: string, name = `${id}.pdf`): ViewerDocument {
  return { id, kind: 'pdf', location: { path: `C:\\work\\${name}`, projectKey: 'C:\\work', relativePath: name }, name, pinned: { resolvedPath: name, size: 1_234_567 }, disk: 'current', watcher: undefined };
}

function media(id: string, name = `${id}.mp4`, location: Partial<Location> = {}): ViewerDocument {
  return { id, kind: 'media', location: { path: `C:\\work\\${name}`, projectKey: 'C:\\work', relativePath: name, ...location }, name, pinned: { resolvedPath: name, size: 53_163_212 }, disk: 'current', watcher: undefined };
}

interface Harness {
  readonly viewers: FileViewers;
  readonly window: ReturnType<typeof fakeWindow>;
  readonly documents: Map<string, Document>;
  readonly built: string[];
  // the format each view was built with
  readonly formats: ViewerFormat[];
  readonly logs: string[];
  readonly repinned: string[];
  readonly warnings: string[];
  readonly errors: string[];
  readonly joined: Array<Promise<unknown>>;
  readonly snapshotDir: string;
  readonly focusAway: Mock<() => void>;
  readonly savePlacement: Mock<() => void>;
  // the path the Save dialog answers, and each path it was opened at
  saveTo: string | undefined;
  readonly dialogs: string[];
  // each toast Save a copy showed, and the action index a toast answers once the promise settles
  readonly notified: Array<readonly [string, string, readonly string[]]>;
  toastAnswer: Promise<number | undefined> | undefined;
  // a location's path as this computer reaches it, in place of its own path
  localPathOf: ((location: Location) => string | undefined) | undefined;
  // every question main asked, and the action index it answers (undefined: Cancel or Escape)
  readonly questions: MessageQuestion[];
  answer: number | undefined;
  // the document listeners still subscribed
  readonly listeners: Array<(change: DocumentChange) => void>;
  session: ViewerSessionDeps | undefined;
  changes: number;
  offline: boolean;
  read: ViewerRangeRead;
  // the bytes of a file reads answer from while set, instead of read
  file: Uint8Array | undefined;
  // runs after each change main publishes
  onChanged: (() => void) | undefined;
  // the theme sheet's text themeCss answers
  css: string;
  // the print hosts main started, each with what main sent it
  readonly hosts: Array<PrintHostChild & { readonly sent: MainToPrintHost[]; tell(message: PrintHostToMain): void }>;
  emit(change: DocumentChange): void;
}

function setUp(platform?: NodeJS.Platform): Harness {
  const window = fakeWindow(1600, platform);
  const listeners: Array<(change: DocumentChange) => void> = [];
  const h = { window, documents: new Map<string, Document>(), built: [] as string[], formats: [] as ViewerFormat[], logs: [] as string[], repinned: [] as string[], warnings: [] as string[], errors: [] as string[], joined: [] as Array<Promise<unknown>>, hosts: [], questions: [] as MessageQuestion[], answer: undefined, dialogs: [] as string[], focusAway: vi.fn<() => void>(), savePlacement: vi.fn<() => void>(), notified: [] as Array<readonly [string, string, readonly string[]]>, listeners, snapshotDir: path.join(os.tmpdir(), `fv-originals-${process.pid}-${Math.random().toString(16).slice(2)}`), session: undefined, changes: 0, offline: false, read: { ok: false, reason: 'unreadable' }, css: ':root { --d-bg: #000; }' } as Partial<Harness> as Harness;
  const deps: FileViewersDeps = {
    documents: {
      get: (id) => h.documents.get(id),
      readRange: async (_id, offset, length) => {
        if (!h.file) return h.read;
        if (h.offline) return { ok: false, reason: 'offline' };
        const slice = h.file.subarray(offset, Math.min(h.file.byteLength, offset + length));
        return { ok: true, size: h.file.byteLength, offset, length: slice.byteLength, chunks: (async function* () { yield slice; })() };
      },
      repin: async (id) => {
        h.repinned.push(id);
        const document = h.documents.get(id) as ViewerDocument;
        document.disk = 'current';
        return true;
      },
      connected: (location) => !(h.offline && location.projectKey === REMOTE_KEY),
      onDidChange: (listener) => {
        listeners.push(listener);
        return { dispose: () => void listeners.splice(listeners.indexOf(listener), 1) };
      },
    },
    hostLabel: (authority) => ({ hostId: authority, name: 'build-box' }),
    language: () => ({ lang: 'en', dir: 'ltr' }),
    labels: (fileName) => ({ video: `Video: ${fileName}`, audio: `Audio: ${fileName}` }),
    themeCss: async () => h.css,
    buildView: (token, format) => {
      h.built.push(token);
      h.formats.push(format);
      return new WebContentsView({ webPreferences: {} });
    },
    createSession: async (session) => {
      h.session = session;
    },
    asset: async () => undefined,
    pdfjs: async () => undefined,
    font: async () => undefined,
    changed: () => {
      h.changes++;
      h.onChanged?.();
    },
    focusAway: h.focusAway,
    savePlacement: h.savePlacement,
    onWillEnterFullScreen: (listener) => {
      window.on(WILL_ENTER_FULL_SCREEN, listener);
      return { dispose: () => void window.removeListener(WILL_ENTER_FULL_SCREEN, listener) };
    },
    localPath: (location) => (h.localPathOf ? h.localPathOf(location) : location.path),
    copies: {
      chooseFile: async (options) => {
        h.dialogs.push(options.defaultPath);
        return h.saveTo;
      },
      ask: async (question) => {
        h.questions.push(question);
        return h.answer;
      },
      notify: async (severity, message, actions) => {
        h.notified.push([severity, message, actions]);
        return h.toastAnswer;
      },
      openCopy: async () => undefined,
      reveal: async () => undefined,
      downloadsDir: () => 'C:\\Users\\a\\Downloads',
      joinQuit: (work) => h.joined.push(work),
      t: (message, ...args) => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)])),
    },
    prints: {
      startHost: async () => {
        let listener: ((message: PrintHostToMain) => void) | undefined;
        let exit!: (description: string) => void;
        const sent: MainToPrintHost[] = [];
        const host = {
          sent,
          send: async (message: MainToPrintHost) => {
            sent.push(message);
          },
          onMessage: (next: (message: PrintHostToMain) => void) => {
            listener = next;
          },
          tell: (message: PrintHostToMain) => listener!(message),
          exited: new Promise<string>((resolve) => {
            exit = resolve;
          }),
          kill: vi.fn(() => exit('signal SIGKILL')),
          bringForward: vi.fn(),
          watchDialog: vi.fn(),
          stopDialogWatch: vi.fn(),
        };
        h.hosts.push(host);
        return host;
      },
      printsTo: () => false,
    },
    snapshotDir: h.snapshotDir,
    warn: (message) => h.warnings.push(message),
    error: (message) => h.errors.push(message),
    log: (line) => h.logs.push(line),
    ...(platform ? { platform } : {}),
  };
  Object.assign(h, { viewers: new FileViewers(deps), emit: (change: DocumentChange) => listeners.forEach((listener) => listener(change)) });
  h.viewers.attach(window as never, vi.fn());
  return h;
}

const views = (h: Harness): FakeView[] => h.window.children as FakeView[];
const contentsOf = (view: FakeView): WebContents => view.webContents as unknown as WebContents;
const report = (h: Harness, view: FakeView, value: Partial<ViewerReport> = {}): void => h.viewers.report(h.viewers.viewOf(contentsOf(view))!, { ...REPORT, ...value });

/** Tab t1's media view, shown ready over CARD. */
async function shownMedia(h: Harness): Promise<FakeView> {
  h.documents.set('d1', media('d1'));
  h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'd1', format: 'media' }], 't1');
  h.viewers.setBounds({ tabId: 't1', bounds: CARD, radius: 8 });
  await flush();
  const [view] = views(h);
  report(h, view!);
  return view!;
}

let h: Harness;

afterEach(async () => {
  await Promise.all(h.joined);
  await fs.rm(h.snapshotDir, { recursive: true, force: true });
});

beforeEach(() => {
  h = setUp();
});

describe('a viewer tab\'s view', () => {
  it('is built for the active tab, loads its own token\'s page, and shows over the card only once the page reports ready', async () => {
    h.documents.set('d1', media('d1', 'demo.mp4'));
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'd1', format: 'media' }], 't1');
    h.viewers.setBounds({ tabId: 't1', bounds: CARD, radius: 8 });
    await flush();
    const [view] = views(h);
    expect(view!.webContents.loadURL).toHaveBeenCalledWith(`damocles-viewer://${h.built[0]}/`);
    expect(h.session?.tokenOf(view!.webContents.id)).toBe(h.built[0]);
    expect(view!.getVisible()).toBe(false);
    expect(h.viewers.state('t1')).toEqual({ kind: 'media', status: 'loading', disk: 'current', sizeBytes: 53_163_212 });
    report(h, view!);
    expect(view!.getVisible()).toBe(true);
    expect(view!.bounds).toEqual(CARD);
    expect(view!.setBorderRadius).toHaveBeenLastCalledWith(8);
    expect(h.viewers.state('t1')).toEqual({ kind: 'media', status: 'ready', disk: 'current', media: 'video', width: 1920, height: 1080, durationMs: 141_000, sizeBytes: 53_163_212 });
    report(h, view!, { state: 'unsupported', media: 'unknown', width: 0, height: 0, durationMs: 0 });
    expect(view!.getVisible()).toBe(false);
    expect(h.viewers.state('t1')).toMatchObject({ status: 'unsupported' });
    expect(h.viewers.state('t1')).not.toHaveProperty('media');
  });

  it('is built for its tab\'s format, which alone gives a media page its fullscreen permission', async () => {
    h.documents.set('d1', media('d1'));
    h.documents.set('a', pdf('a'));
    const tabs = [{ tabId: 't1', documentId: 'd1', format: 'media' as const }, { tabId: 't2', documentId: 'a', format: 'pdf' as const }];
    h.viewers.viewerTabsChanged(tabs, 't1');
    h.viewers.viewerTabsChanged(tabs, 't2');
    expect(h.formats).toEqual(['media', 'pdf']);
  });

  it('serves the page of a live token with the file\'s name, language and labels', async () => {
    h.documents.set('d1', media('d1', 'talk.webm'));
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'd1', format: 'media' }], 't1');
    await flush();
    const page = await h.viewers.handle(new Request(`damocles-viewer://${h.built[0]}/`));
    expect(await page.text()).toContain('&quot;Video: talk.webm&quot;'.replace(/&quot;/g, '"'));
    expect((await h.viewers.handle(new Request('damocles-viewer://ffffffffffffffffffffffffffffffff/'))).status).toBe(404);
  });

  it('fails as for a crash when its page closes itself, leaving nothing of it in the window', async () => {
    const view = await shownMedia(h);
    const contents = view.webContents;
    view.closePage();
    expect(h.viewers.state('t1').status).toBe('readError');
    expect(views(h)).toEqual([]);
    expect(h.viewers.viewOf(contents as unknown as WebContents)).toBeUndefined();
    expect(contents.close).not.toHaveBeenCalled();
    expect(h.focusAway).not.toHaveBeenCalled();
  });

  it('hands keyboard focus on when its page closes itself while it has it', async () => {
    const view = await shownMedia(h);
    expect(h.viewers.focusPage('t1')).toBe(true);
    view.closePage();
    expect(h.focusAway).toHaveBeenCalledOnce();
  });

  it('leaves keyboard focus where the user moved it when its page closes itself afterwards', async () => {
    const view = await shownMedia(h);
    expect(h.viewers.focusPage('t1')).toBe(true);
    view.webContents.focused = false;
    view.webContents.emit('blur');
    view.closePage();
    expect(h.viewers.state('t1').status).toBe('readError');
    expect(h.focusAway).not.toHaveBeenCalled();
  });

  it('turns read error on a crash or a hang, and Retry pins the file again and builds a new view', async () => {
    h.documents.set('d1', media('d1'));
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'd1', format: 'media' }], 't1');
    await flush();
    const [first] = views(h);
    first!.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(h.viewers.state('t1').status).toBe('readError');
    expect(views(h)).toEqual([]);
    expect(first!.webContents.close).toHaveBeenCalled();
    await h.viewers.action({ tabId: 't1', action: 'reload' });
    await flush();
    expect(h.repinned).toEqual(['d1']);
    expect(h.built).toHaveLength(2);
    expect(h.viewers.state('t1').status).toBe('loading');
    const [second] = views(h);
    second!.webContents.emit('unresponsive');
    expect(h.viewers.state('t1').status).toBe('readError');
    expect(second!.webContents.forcefullyCrashRenderer).toHaveBeenCalled();
    expect(h.logs.join('\n')).not.toContain(h.built[1]);
  });

  it('answers read error, not the page\'s unsupported, once a read of its file failed', async () => {
    h.documents.set('d1', media('d1'));
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'd1', format: 'media' }], 't1');
    await flush();
    const response = await h.viewers.handle(new Request(`damocles-viewer://${h.built[0]}/file`));
    expect(response.status).toBe(500);
    report(h, views(h)[0]!, { state: 'unsupported', media: 'unknown', width: 0, height: 0, durationMs: 0 });
    expect(h.viewers.state('t1').status).toBe('readError');
  });

  it('keeps a view whose read found its file changed or gone showing what it loaded, under the document\'s strip, never read error', async () => {
    const document = media('d1');
    h.documents.set('d1', document);
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'd1', format: 'media' }], 't1');
    h.viewers.setBounds({ tabId: 't1', bounds: CARD, radius: 8 });
    await flush();
    const [view] = views(h);
    report(h, view!, { playing: true });
    for (const reason of ['changed', 'deleted'] as const) {
      // the media element reads on past what it buffered and is refused, as its file changed or went
      h.read = { ok: false, reason };
      document.disk = reason;
      expect((await h.viewers.handle(new Request(`damocles-viewer://${h.built[0]}/file`, { headers: { range: 'bytes=131072-' } }))).status).toBe(412);
      expect(h.viewers.state('t1')).toMatchObject({ status: 'ready', disk: reason });
      expect(view!.getVisible()).toBe(true);
    }
  });

  it.each(['changed', 'deleted', 'unknown'] as const)('answers read error, not the page\'s unsupported, when a read is refused as %s before the page reported ready', async (reason) => {
    h.documents.set('d1', media('d1'));
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'd1', format: 'media' }], 't1');
    await flush();
    h.read = { ok: false, reason };
    expect((await fileOf(h.built[0]!)).status).toBe(reason === 'unknown' ? 404 : 412);
    report(h, views(h)[0]!, { state: 'unsupported', media: 'unknown', width: 0, height: 0, durationMs: 0 });
    expect(h.viewers.state('t1').status).toBe('readError');
  });

  it('answers read error when a read past the reads in flight is refused before the page reported ready, and not once it did', async () => {
    h.file = new Uint8Array(1024);
    h.documents.set('d1', media('d1'));
    h.documents.set('d2', media('d2'));
    const tabs = [{ tabId: 't1', documentId: 'd1', format: 'media' as const }, { tabId: 't2', documentId: 'd2', format: 'media' as const }];
    h.viewers.viewerTabsChanged(tabs, 't2');
    await flush();
    h.viewers.viewerTabsChanged(tabs, 't1');
    await flush();
    // t2's view was built first
    const t1View = views(h).find((view) => h.viewers.tokenOf(view.webContents.id) === h.built[1])!;
    report(h, t1View);
    const open: Response[] = [];
    for (const token of h.built) {
      for (let at = 0; at < MAX_FILE_READS_IN_FLIGHT; at++) open.push(await fileOf(token));
      expect((await fileOf(token)).status).toBe(429);
    }
    expect(h.viewers.state('t2').status).toBe('readError');
    expect(h.viewers.state('t1').status).toBe('ready');
    for (const response of open) await response.body?.cancel();
  });

  it('marks only the view whose read failed: a failing read of the view Reload replaced leaves the new one loading', async () => {
    h.file = new Uint8Array(FILE_CHUNK_BYTES + 10);
    h.documents.set('d1', media('d1'));
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'd1', format: 'media' }], 't1');
    await flush();
    report(h, views(h)[0]!);
    const old = await fileOf(h.built[0]!);
    expect(old.status).toBe(200);
    await h.viewers.action({ tabId: 't1', action: 'reload' });
    await flush();
    expect(h.built).toHaveLength(2);
    h.file = undefined;
    await expect(old.arrayBuffer()).rejects.toThrow();
    expect(h.viewers.state('t1').status).toBe('loading');
  });

  it('answers no view and no token for the webContents of a view that went', async () => {
    h.documents.set('d1', media('d1'));
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'd1', format: 'media' }], 't1');
    await flush();
    const [view] = views(h);
    expect(h.viewers.viewOf(contentsOf(view!))).toBeDefined();
    view!.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(h.viewers.viewOf(contentsOf(view!))).toBeUndefined();
    expect(h.viewers.tokenOf(view!.webContents.id)).toBeUndefined();
    expect(h.session?.tokenOf(view!.webContents.id)).toBeUndefined();
    expect(h.session?.liveToken(h.built[0]!)).toBe(false);
    expect((await fileOf(h.built[0]!)).status).toBe(404);
  });

  it('pauses the page once its file changed or went, and builds it again under a new name after a rename', async () => {
    const document = media('d1', 'a.mp4');
    h.documents.set('d1', document);
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'd1', format: 'media' }], 't1');
    await flush();
    const [view] = views(h);
    document.disk = 'changed';
    h.emit({ documentId: 'd1', content: false });
    expect(view!.webContents.send).toHaveBeenCalledWith('damocles:viewer:command', { kind: 'pause' });
    expect(h.viewers.state('t1').disk).toBe('changed');
    document.name = 'b.mp4';
    h.emit({ documentId: 'd1', content: false });
    await flush();
    expect(h.built).toHaveLength(2);
    expect(view!.webContents.close).toHaveBeenCalled();
  });

  it('inserts the theme sheet in each document and swaps it when the look changes', async () => {
    h.documents.set('d1', media('d1'));
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'd1', format: 'media' }], 't1');
    await flush();
    const contents = views(h)[0]!.webContents as unknown as { insertCSS: ReturnType<typeof vi.fn>; removeInsertedCSS: ReturnType<typeof vi.fn> };
    await flush();
    expect(contents.insertCSS).toHaveBeenCalledWith(':root { --d-bg: #000; }', { cssOrigin: 'author' });
    h.css = ':root { --d-bg: #fff; }';
    h.viewers.themeChanged();
    await flush();
    expect(contents.insertCSS).toHaveBeenCalledTimes(2);
    expect(contents.insertCSS).toHaveBeenLastCalledWith(':root { --d-bg: #fff; }', { cssOrigin: 'author' });
    expect(contents.removeInsertedCSS).toHaveBeenCalledWith('css-1');
  });

  // a focus change is a theme change, for the chats' moving wallpapers, that leaves this sheet's text as it was
  it('keeps the inserted sheet when the look changes but its text does not, and inserts it again in a new document', async () => {
    h.documents.set('d1', media('d1'));
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'd1', format: 'media' }], 't1');
    await flush();
    await flush();
    const contents = views(h)[0]!.webContents as unknown as { insertCSS: ReturnType<typeof vi.fn>; removeInsertedCSS: ReturnType<typeof vi.fn>; emit(event: string): void };
    expect(contents.insertCSS).toHaveBeenCalledOnce();
    h.viewers.themeChanged();
    h.viewers.themeChanged();
    await flush();
    expect(contents.insertCSS).toHaveBeenCalledOnce();
    expect(contents.removeInsertedCSS).not.toHaveBeenCalled();
    contents.emit('dom-ready');
    await flush();
    expect(contents.insertCSS).toHaveBeenCalledTimes(2);
    h.css = ':root { --d-bg: #fff; }';
    h.viewers.themeChanged();
    await flush();
    expect(contents.insertCSS).toHaveBeenCalledTimes(3);
    expect(contents.removeInsertedCSS).toHaveBeenCalledExactlyOnceWith('css-2');
  });

  it('logs a viewer page load that failed, but not one its view\'s close cancelled', async () => {
    const aborted = (): Error => Object.assign(new Error('ERR_ABORTED (-3) loading the viewer'), { errno: -3, code: 'ERR_ABORTED' });
    const loading = (tabId: string): Array<{ tabId: string; documentId: string; format: 'media' }> => [{ tabId, documentId: tabId, format: 'media' }];
    const loads = (): string[] => h.logs.filter((line) => line.includes('loading a viewer'));
    h.documents.set('t1', media('t1'));
    h.viewers.viewerTabsChanged(loading('t1'), 't1');
    vi.mocked(contentsOf(views(h)[0]!).loadURL).mockRejectedValueOnce(aborted());
    await flush();
    await flush();
    expect(loads()).toEqual(['[file-viewer] loading a viewer failed (ERR_ABORTED)']);
    h.documents.set('t2', media('t2'));
    h.viewers.viewerTabsChanged(loading('t2'), 't2');
    let cancel!: () => void;
    vi.mocked(contentsOf(views(h).at(-1)!).loadURL).mockImplementationOnce(() => new Promise((_resolve, reject) => (cancel = () => reject(aborted()))));
    await flush();
    h.viewers.viewerTabsChanged([], null);
    cancel();
    await flush();
    expect(loads()).toHaveLength(1);
  });

  it('logs a sheet the live page failed to take, but not one its view\'s close cancelled', async () => {
    h.documents.set('d1', media('d1'));
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'd1', format: 'media' }], 't1');
    await flush();
    await flush();
    const contents = views(h)[0]!.webContents as unknown as { insertCSS: ReturnType<typeof vi.fn> };
    let look = 0;
    const pending = (): (() => void) => {
      let fail!: () => void;
      contents.insertCSS.mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = () => reject(new Error('Render frame was disposed before the request completed')))));
      h.css = `:root { --d-bg: #00${++look}; }`;
      h.viewers.themeChanged();
      return () => fail();
    };
    const theming = (): string[] => h.logs.filter((line) => line.includes('theming'));
    let fail = pending();
    await flush();
    fail();
    await flush();
    expect(theming()).toEqual(['[file-viewer] theming a viewer\'s page failed: Render frame was disposed before the request completed']);
    fail = pending();
    await flush();
    h.viewers.detach();
    fail();
    await flush();
    expect(theming()).toHaveLength(1);
  });

  it('keeps at most four live views, never destroying a playing or picture-in-picture one', async () => {
    const tabs = Array.from({ length: MAX_LIVE_VIEWER_VIEWS + 2 }, (_, index) => ({ tabId: `t${index}`, documentId: `d${index}`, format: 'media' as const }));
    for (const { documentId } of tabs) h.documents.set(documentId, media(documentId));
    for (const [index, tab] of tabs.entries()) {
      h.viewers.viewerTabsChanged(tabs, tab.tabId);
      await flush();
      const live = h.viewers.viewOf(contentsOf(views(h).at(-1)!))!;
      // the first plays, the second is picture-in-picture
      if (index < 2) h.viewers.report(live, { ...REPORT, playing: index === 0, pictureInPicture: index === 1 });
    }
    expect(views(h)).toHaveLength(MAX_LIVE_VIEWER_VIEWS);
    const kept = new Set(views(h).map((view) => h.viewers.viewOf(contentsOf(view))));
    expect(h.viewers.state('t0').status).toBe('ready');
    expect(h.viewers.state('t1').status).toBe('ready');
    expect(h.viewers.state('t2').status).toBe('loading');
    expect(kept.size).toBe(MAX_LIVE_VIEWER_VIEWS);
  });

  it('answers offline and old server from the document, naming the host', async () => {
    const remote = media('d1', 'clip.mp4', { projectKey: REMOTE_KEY });
    h.documents.set('d1', remote);
    h.documents.set('p1', { id: 'p1', kind: 'offline', location: remote.location, name: 'clip.mp4' });
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'p1', format: 'media' }], 't1');
    expect(h.viewers.state('t1')).toEqual({ kind: 'media', status: 'offline', disk: 'current', hostName: 'build-box', hostId: authorityKeyOfProject(REMOTE_KEY) });
    expect(views(h)).toEqual([]);
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'd1', format: 'media' }], 't1');
    await flush();
    expect(views(h)).toHaveLength(1);
    h.offline = true;
    h.viewers.connectionsChanged();
    expect(h.viewers.state('t1').status).toBe('offline');
    h.offline = false;
    h.viewers.connectionsChanged();
    await flush();
    expect(h.built).toHaveLength(2);
    remote.updateServer = true;
    expect(h.viewers.state('t1').status).toBe('oldServer');
  });
});

const PDF_READY: PdfReport = { format: 'pdf', state: 'ready', page: 4, pages: 120, zoom: 'percent', percent: 125, rotation: 90, loadedPercent: 100, find: { current: 3, total: 17 }, form: 'none' };
const SENTINEL = 'SENTINEL-7f3a';
const pdfReport = (view: FakeView, value: Partial<PdfReport> = {}): void => h.viewers.report(h.viewers.viewOf(contentsOf(view))!, { ...PDF_READY, ...value });
const sent = (view: FakeView): unknown[][] => (view.webContents.send as ReturnType<typeof vi.fn>).mock.calls;
// resolves once the tab's original is kept
const kept = (tabId: string): Promise<void> => new Promise((resolve) => {
  h.onChanged = () => {
    if (h.viewers.state(tabId).kind === 'pdf' && (h.viewers.state(tabId) as { original?: string }).original === 'kept') resolve();
  };
});
const fileOf = (token: string, headers: Record<string, string> = {}): Promise<Response> => h.viewers.handle(new Request(`damocles-viewer://${token}/file`, { headers }));

// Two PDF tabs and a media tab, each with a live view, t1 active and shown.
async function threeTabs(): Promise<{ a: FakeView; b: FakeView; m: FakeView }> {
  h.documents.set('a', pdf('a', 'lease-agreement.pdf'));
  h.documents.set('b', pdf('b'));
  h.documents.set('m', media('m'));
  const tabs = [{ tabId: 't1', documentId: 'a', format: 'pdf' as const }, { tabId: 't2', documentId: 'b', format: 'pdf' as const }, { tabId: 't3', documentId: 'm', format: 'media' as const }];
  for (const tab of ['t3', 't2', 't1']) {
    h.viewers.viewerTabsChanged(tabs, tab);
    await flush();
  }
  h.viewers.setBounds({ tabId: 't1', bounds: CARD, radius: 8 });
  const byToken = (documentId: string): FakeView => views(h).find((view) => h.viewers.viewOf(contentsOf(view))?.fileName === h.documents.get(documentId)!.name)!;
  return { a: byToken('a'), b: byToken('b'), m: byToken('m') };
}

describe('a viewer page\'s fullscreen', () => {
  const WHOLE = { x: 0, y: 0, width: 1600, height: 800 };
  const EXIT = [VIEWER_COMMAND_CHANNEL, { kind: 'exit-fullscreen' }];

  // What Electron tells a page that left each time main has it told: fullscreen while a transition runs (IsFullscreenForTabOrPending).
  const tellings = (view: FakeView): boolean[] => {
    const told: boolean[] = [];
    view.webContents.setZoomLevel.mockImplementation(() => void told.push(h.window.screen.transition !== undefined));
    return told;
  };
  const moveMouse = (view: FakeView): void => void view.webContents.emit('before-mouse-event', {}, { type: 'mouseMove', button: 'left', modifiers: [] });
  const pressKey = (view: FakeView): void => void view.webContents.emit('before-input-event', {}, { type: 'keyDown', code: 'KeyF' });

  it('takes the window into fullscreen with the page and out again with it', async () => {
    const view = await shownMedia(h);
    view.webContents.emit('enter-html-full-screen');
    expect(h.window.setFullScreen.mock.calls).toEqual([[true]]);
    expect(view.bounds).toEqual(WHOLE);
    expect(view.setBorderRadius).toHaveBeenLastCalledWith(0);
    view.webContents.emit('leave-html-full-screen');
    expect(h.window.setFullScreen.mock.calls).toEqual([[true], [false]]);
    expect(view.bounds).toEqual(CARD);
    expect(view.setBorderRadius).toHaveBeenLastCalledWith(8);
    expect(vi.mocked(view.webContents.send).mock.calls).not.toContainEqual(EXIT);
  });

  it('leaves a fullscreen window the user chose as it is when the page leaves its own fullscreen', async () => {
    h.window.setFullScreen(true);
    h.window.setFullScreen.mockClear();
    const view = await shownMedia(h);
    view.webContents.emit('enter-html-full-screen');
    expect(view.bounds).toEqual(WHOLE);
    view.webContents.emit('leave-html-full-screen');
    expect(view.bounds).toEqual(CARD);
    expect(h.window.setFullScreen).not.toHaveBeenCalled();
  });

  it('ends the page\'s fullscreen and lays the view on its card once the window leaves fullscreen without the page', async () => {
    const view = await shownMedia(h);
    view.webContents.emit('enter-html-full-screen');
    // the green button, the Window menu or any other setFullScreen(false)
    h.window.screen.full = false;
    h.window.emit('leave-full-screen');
    expect(view.bounds).toEqual(CARD);
    expect(vi.mocked(view.webContents.send).mock.calls).toContainEqual(EXIT);
    view.webContents.emit('leave-html-full-screen');
    expect(h.window.setFullScreen.mock.calls).toEqual([[true]]);
    expect(view.bounds).toEqual(CARD);
  });

  it('on macOS puts the view of a page that left during the window\'s enter on its card at once, tells the page once the window entered, and the window leaves', async () => {
    h = setUp('darwin');
    const view = await shownMedia(h);
    view.webContents.emit('enter-html-full-screen');
    expect(view.bounds).toEqual(WHOLE);
    // Esc or exitFullscreen() mid-animation: Electron still tells the page it is fullscreen
    view.webContents.emit('leave-html-full-screen');
    expect(view.bounds).toEqual(CARD);
    expect(view.setBorderRadius).toHaveBeenLastCalledWith(8);
    // a leave asked now would run as an HTML transition, which tells the page it is fullscreen again
    expect(h.window.setFullScreen.mock.calls).toEqual([[true]]);
    expect(h.viewers.ownsFullScreen()).toBe(true);
    const told = tellings(view);
    h.window.endTransition();
    expect(told).toEqual([false]);
    expect(h.window.setFullScreen.mock.calls).toEqual([[true], [false]]);
    expect(h.viewers.ownsFullScreen()).toBe(true);
    h.window.endTransition();
    expect(h.window.isFullScreen()).toBe(false);
    expect(h.viewers.ownsFullScreen()).toBe(false);
    expect(view.bounds).toEqual(CARD);
    expect(told.at(-1)).toBe(false);
    expect(vi.mocked(view.webContents.send).mock.calls).not.toContainEqual(EXIT);
  });

  it('on macOS gives the window back to a page that went fullscreen again while the window was leaving', async () => {
    h = setUp('darwin');
    const view = await shownMedia(h);
    view.webContents.emit('enter-html-full-screen');
    h.window.endTransition();
    view.webContents.emit('leave-html-full-screen');
    view.webContents.emit('enter-html-full-screen');
    expect(h.window.setFullScreen.mock.calls).toEqual([[true], [false]]);
    h.window.endTransition();
    expect(h.window.setFullScreen.mock.calls).toEqual([[true], [false], [true]]);
    expect(view.bounds).toEqual(WHOLE);
    h.window.endTransition();
    expect(h.viewers.ownsFullScreen()).toBe(true);
    expect(vi.mocked(view.webContents.send).mock.calls).not.toContainEqual(EXIT);
    view.webContents.emit('leave-html-full-screen');
    h.window.endTransition();
    expect(h.window.isFullScreen()).toBe(false);
  });

  it.each([['the mouse moves over it', moveMouse], ['it gets a key', pressKey]])('on macOS tells a page that left during an enter macOS failed once %s', async (_name, input) => {
    h = setUp('darwin');
    const view = await shownMedia(h);
    view.webContents.emit('enter-html-full-screen');
    view.webContents.emit('leave-html-full-screen');
    const told = tellings(view);
    input(view);
    expect(told).toEqual([]);
    h.window.endTransition('failed');
    expect(view.bounds).toEqual(CARD);
    input(view);
    input(view);
    expect(told).toEqual([false]);
    expect(h.window.setFullScreen.mock.calls).toEqual([[true]]);
  });

  it('on macOS tells a page that left during a failed enter at once when AppKit says the window left', async () => {
    h = setUp('darwin');
    const view = await shownMedia(h);
    view.webContents.emit('enter-html-full-screen');
    view.webContents.emit('leave-html-full-screen');
    const told = tellings(view);
    h.window.endTransition('failed as left');
    expect(told).toEqual([false]);
    expect(h.viewers.ownsFullScreen()).toBe(false);
    h.window.toggleFullScreen();
    h.window.endTransition();
    expect(h.window.setFullScreen.mock.calls).toEqual([[true]]);
  });

  it('on macOS lets the window\'s placement be saved again once an enter failed', async () => {
    h = setUp('darwin');
    const view = await shownMedia(h);
    view.webContents.emit('enter-html-full-screen');
    expect(h.viewers.ownsFullScreen()).toBe(true);
    h.window.endTransition('failed');
    expect(h.viewers.ownsFullScreen()).toBe(false);
    view.webContents.emit('leave-html-full-screen');
    expect(h.viewers.ownsFullScreen()).toBe(false);
  });

  it('on macOS lets a page still fullscreen when the enter failed leave, and asks the window again for the next page fullscreen', async () => {
    h = setUp('darwin');
    const view = await shownMedia(h);
    view.webContents.emit('enter-html-full-screen');
    h.window.endTransition('failed');
    moveMouse(view);
    expect(view.bounds).toEqual(WHOLE);
    view.webContents.emit('leave-html-full-screen');
    expect(view.bounds).toEqual(CARD);
    expect(h.window.setFullScreen.mock.calls).toEqual([[true]]);
    view.webContents.emit('enter-html-full-screen');
    expect(h.window.setFullScreen.mock.calls).toEqual([[true], [true]]);
    expect(view.bounds).toEqual(WHOLE);
    h.window.endTransition();
    expect(h.viewers.ownsFullScreen()).toBe(true);
    view.webContents.emit('leave-html-full-screen');
    h.window.endTransition();
    expect(h.window.isFullScreen()).toBe(false);
    expect(view.bounds).toEqual(CARD);
  });

  it.each([
    ['its page left during the enter', (view: FakeView) => view.webContents.emit('leave-html-full-screen'), () => undefined],
    ['its tab closed during the enter', () => h.viewers.viewerTabsChanged([], null), () => undefined],
    ['its page left once the user\'s fullscreen was entered', () => undefined, (view: FakeView) => view.webContents.emit('leave-html-full-screen')],
  ])('on macOS never undoes a fullscreen the user chose after an enter failed when %s', async (_name, during, after) => {
    h = setUp('darwin');
    const view = await shownMedia(h);
    view.webContents.emit('enter-html-full-screen');
    during(view);
    h.window.endTransition('failed');
    // the green button, with no input in the view before it
    h.window.toggleFullScreen();
    const told = tellings(view);
    h.window.endTransition();
    after(view);
    expect(h.window.setFullScreen.mock.calls).toEqual([[true]]);
    expect(h.window.isFullScreen()).toBe(true);
    expect(h.viewers.ownsFullScreen()).toBe(false);
    expect(told).toEqual(h.viewers.viewOf(contentsOf(view)) ? [false] : []);
  });

  it('on macOS asks the window for the next page fullscreen once an enter of the user\'s own failed', async () => {
    h = setUp('darwin');
    const view = await shownMedia(h);
    h.window.toggleFullScreen();
    view.webContents.emit('enter-html-full-screen');
    h.window.endTransition('failed');
    view.webContents.emit('leave-html-full-screen');
    expect(view.bounds).toEqual(CARD);
    expect(h.window.setFullScreen).not.toHaveBeenCalled();
    view.webContents.emit('enter-html-full-screen');
    expect(h.window.setFullScreen.mock.calls).toEqual([[true]]);
    h.window.endTransition();
    expect(h.viewers.ownsFullScreen()).toBe(true);
    view.webContents.emit('leave-html-full-screen');
    h.window.endTransition();
    expect(h.window.isFullScreen()).toBe(false);
  });

  it('on macOS tells a page that left during a failed enter at its next input when the user\'s own enter failed after it', async () => {
    h = setUp('darwin');
    const view = await shownMedia(h);
    view.webContents.emit('enter-html-full-screen');
    view.webContents.emit('leave-html-full-screen');
    h.window.endTransition('failed');
    h.window.toggleFullScreen();
    h.window.endTransition('failed');
    const told = tellings(view);
    moveMouse(view);
    moveMouse(view);
    expect(told).toEqual([false]);
  });

  it('takes the window out of the fullscreen a page held when its tab closes', async () => {
    const view = await shownMedia(h);
    view.webContents.emit('enter-html-full-screen');
    h.viewers.viewerTabsChanged([], null);
    expect(h.window.setFullScreen.mock.calls).toEqual([[true], [false]]);
  });

  it.each([
    ['crashes', (view: FakeView) => view.webContents.emit('render-process-gone', {}, { reason: 'crashed' })],
    ['hangs', (view: FakeView) => view.webContents.emit('unresponsive')],
    ['closes itself', (view: FakeView) => view.closePage()],
  ])('takes the window out of the fullscreen a page held when the page %s', async (_name, end) => {
    const view = await shownMedia(h);
    view.webContents.emit('enter-html-full-screen');
    end(view);
    expect(h.window.setFullScreen.mock.calls).toEqual([[true], [false]]);
    expect(h.window.isFullScreen()).toBe(false);
  });

  const TABS = [{ tabId: 't1', documentId: 'd1', format: 'media' as const }, { tabId: 't2', documentId: 'd2', format: 'media' as const }];
  const exits = (view: FakeView): number => sent(view).filter(([channel, command]) => channel === VIEWER_COMMAND_CHANNEL && (command as { kind: string }).kind === 'exit-fullscreen').length;
  const UNPLAYED = { media: 'unknown', width: 0, height: 0, durationMs: 0 } as const;

  it.each<[string, (view: FakeView) => void | Promise<unknown>]>([
    ['another tab shows', () => h.viewers.viewerTabsChanged(TABS, 't2')],
    ['its page cannot play the format', (view) => report(h, view, { state: 'unsupported', ...UNPLAYED })],
    ['its page cannot read the file', (view) => report(h, view, { state: 'readError', ...UNPLAYED })],
    ['a read of its file fails', () => fileOf(h.built[0]!)],
    ['its host goes offline', () => {
      h.offline = true;
      h.viewers.connectionsChanged();
    }],
    ['its pane closes', () => h.viewers.setBounds(undefined)],
  ])('ends a page\'s fullscreen once when its view hides because %s, and the window leaves with it', async (_name, hide) => {
    h.documents.set('d1', media('d1', 'd1.mp4', { projectKey: REMOTE_KEY }));
    h.documents.set('d2', media('d2'));
    h.viewers.viewerTabsChanged(TABS, 't1');
    h.viewers.setBounds({ tabId: 't1', bounds: CARD, radius: 8 });
    await flush();
    const [view] = views(h);
    report(h, view!);
    view!.webContents.emit('enter-html-full-screen');
    await hide(view!);
    expect(view!.getVisible()).toBe(false);
    // nothing shows it again
    h.viewers.setBounds(undefined);
    h.viewers.themeChanged();
    expect(exits(view!)).toBe(1);
    expect(h.window.setFullScreen.mock.calls).toEqual([[true]]);
    view!.webContents.emit('leave-html-full-screen');
    expect(h.window.setFullScreen.mock.calls).toEqual([[true], [false]]);
    expect(h.viewers.ownsFullScreen()).toBe(false);
    expect(exits(view!)).toBe(1);
  });

  it('never takes the window into fullscreen for a page whose view hid before it entered its own, and ends that page\'s fullscreen', async () => {
    const view = await shownMedia(h);
    h.documents.set('d2', media('d2'));
    h.viewers.viewerTabsChanged(TABS, 't2');
    expect(exits(view)).toBe(0);
    view.webContents.emit('enter-html-full-screen');
    expect(exits(view)).toBe(1);
    view.webContents.emit('leave-html-full-screen');
    expect(h.window.setFullScreen).not.toHaveBeenCalled();
    expect(h.viewers.ownsFullScreen()).toBe(false);
  });

  it('on macOS never gives the window back to a page whose view hid while the window was leaving', async () => {
    h = setUp('darwin');
    const view = await shownMedia(h);
    view.webContents.emit('enter-html-full-screen');
    h.window.endTransition();
    view.webContents.emit('leave-html-full-screen');
    view.webContents.emit('enter-html-full-screen');
    report(h, view, { state: 'unsupported', ...UNPLAYED });
    expect(exits(view)).toBe(1);
    h.window.endTransition();
    view.webContents.emit('leave-html-full-screen');
    expect(h.window.setFullScreen.mock.calls).toEqual([[true], [false]]);
    expect(h.window.isFullScreen()).toBe(false);
  });

  it('ends the shown page\'s fullscreen when main moves keyboard focus elsewhere, its view back on its card and showing', async () => {
    const view = await shownMedia(h);
    h.viewers.exitFullScreen();
    expect(exits(view)).toBe(0);
    view.webContents.emit('enter-html-full-screen');
    h.viewers.exitFullScreen();
    expect(exits(view)).toBe(1);
    view.webContents.emit('leave-html-full-screen');
    expect(h.window.setFullScreen.mock.calls).toEqual([[true], [false]]);
    expect(view.getVisible()).toBe(true);
    expect(view.bounds).toEqual(CARD);
    expect(h.focusAway).not.toHaveBeenCalled();
  });

  it('saves the window\'s placement just before each page\'s fullscreen takes the window, while it still counts as the user\'s', async () => {
    h = setUp('darwin');
    const view = await shownMedia(h);
    const seen: Array<{ owned: boolean; asked: number }> = [];
    h.savePlacement.mockImplementation(() => void seen.push({ owned: h.viewers.ownsFullScreen(), asked: h.window.setFullScreen.mock.calls.length }));
    view.webContents.emit('enter-html-full-screen');
    expect(seen).toEqual([{ owned: false, asked: 0 }]);
    h.window.endTransition();
    view.webContents.emit('leave-html-full-screen');
    view.webContents.emit('enter-html-full-screen');
    expect(seen).toHaveLength(1);
    h.window.endTransition();
    expect(seen).toEqual([{ owned: false, asked: 0 }, { owned: false, asked: 2 }]);
  });

  it('on Linux takes the window out of the fullscreen of a page that ended while the window was hidden once it shows', async () => {
    h = setUp('linux');
    const view = await shownMedia(h);
    view.webContents.emit('enter-html-full-screen');
    h.window.hide();
    view.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(h.window.isFullScreen()).toBe(true);
    expect(h.viewers.ownsFullScreen()).toBe(true);
    h.window.show();
    expect(h.window.isFullScreen()).toBe(false);
    expect(h.viewers.ownsFullScreen()).toBe(false);
    // a later show leaves the user's own fullscreen alone
    h.window.setFullScreen(true);
    h.window.hide();
    h.window.show();
    expect(h.window.isFullScreen()).toBe(true);
  });

  it('on Linux keeps the window in the fullscreen of a page that still holds it after the window was hidden', async () => {
    h = setUp('linux');
    const view = await shownMedia(h);
    view.webContents.emit('enter-html-full-screen');
    h.window.hide();
    h.window.show();
    expect(h.window.setFullScreen.mock.calls).toEqual([[true]]);
    view.webContents.emit('leave-html-full-screen');
    expect(h.window.isFullScreen()).toBe(false);
  });

  it('takes the window out of the fullscreen a hidden page held when its view is destroyed to make room', async () => {
    const tabs = Array.from({ length: MAX_LIVE_VIEWER_VIEWS + 1 }, (_, index) => ({ tabId: `t${index}`, documentId: `d${index}`, format: 'media' as const }));
    for (const { documentId } of tabs) h.documents.set(documentId, media(documentId));
    h.viewers.viewerTabsChanged(tabs, 't0');
    h.viewers.setBounds({ tabId: 't0', bounds: CARD, radius: 8 });
    await flush();
    const [owner] = views(h);
    report(h, owner!);
    owner!.webContents.emit('enter-html-full-screen');
    // the page has not left the fullscreen the tab switch ended yet
    for (const { tabId } of tabs.slice(1)) {
      h.viewers.viewerTabsChanged(tabs, tabId);
      await flush();
    }
    expect(h.viewers.viewOf(contentsOf(owner!))).toBeUndefined();
    expect(h.window.setFullScreen.mock.calls).toEqual([[true], [false]]);
  });

  it.each(['detach', 'dispose'] as const)('builds no view and leaves the window\'s fullscreen as it is at %s, and stops watching the window', async (end) => {
    h.documents.set('d1', media('d1'));
    h.documents.set('d2', media('d2'));
    const tabs = [{ tabId: 't2', documentId: 'd2', format: 'media' as const }, { tabId: 't1', documentId: 'd1', format: 'media' as const }];
    h.viewers.viewerTabsChanged(tabs, 't1');
    h.viewers.setBounds({ tabId: 't1', bounds: CARD, radius: 8 });
    await flush();
    const [owner] = views(h);
    report(h, owner!);
    owner!.webContents.emit('enter-html-full-screen');
    // t2 shows before t1's page left the fullscreen the switch ended
    h.viewers.viewerTabsChanged(tabs, 't2');
    await flush();
    const built = h.built.length;
    h.viewers[end]();
    await flush();
    expect(h.built).toHaveLength(built);
    expect(h.window.setFullScreen.mock.calls).toEqual([[true]]);
    expect(h.window.listenerCount('enter-full-screen')).toBe(0);
    expect(h.window.listenerCount('leave-full-screen')).toBe(0);
    expect(h.window.listenerCount('show')).toBe(0);
    expect(h.window.listenerCount(WILL_ENTER_FULL_SCREEN)).toBe(end === 'dispose' ? 0 : 1);
  });

  it('watches the window once however often it is attached', () => {
    h.viewers.attach(h.window as never, vi.fn());
    expect(h.window.listenerCount('enter-full-screen')).toBe(1);
    expect(h.window.listenerCount('leave-full-screen')).toBe(1);
  });

  it('takes a fullscreen the window was in when attached as the user\'s', async () => {
    h.viewers.detach();
    h.window.screen.full = true;
    h.viewers.attach(h.window as never, vi.fn());
    const view = await shownMedia(h);
    view.webContents.emit('enter-html-full-screen');
    expect(view.bounds).toEqual(WHOLE);
    view.webContents.emit('leave-html-full-screen');
    expect(view.bounds).toEqual(CARD);
    expect(h.window.setFullScreen).not.toHaveBeenCalled();
    expect(h.window.isFullScreen()).toBe(true);
  });

  it('owns only a fullscreen a page drove, never one the user chose', async () => {
    const view = await shownMedia(h);
    expect(h.viewers.ownsFullScreen()).toBe(false);
    view.webContents.emit('enter-html-full-screen');
    expect(h.viewers.ownsFullScreen()).toBe(true);
    view.webContents.emit('leave-html-full-screen');
    expect(h.viewers.ownsFullScreen()).toBe(false);
    h.window.setFullScreen(true);
    view.webContents.emit('enter-html-full-screen');
    expect(h.viewers.ownsFullScreen()).toBe(false);
  });

  it('keeps a page\'s fullscreen inside its card when the window cannot go fullscreen, and a later fullscreen stays the user\'s', async () => {
    h.window.screen.fullScreenable = false;
    const view = await shownMedia(h);
    view.webContents.emit('enter-html-full-screen');
    expect(view.bounds).toEqual(CARD);
    view.webContents.emit('leave-html-full-screen');
    expect(view.bounds).toEqual(CARD);
    h.window.screen.fullScreenable = true;
    h.window.setFullScreen(true);
    expect(h.window.isFullScreen()).toBe(true);
    expect(h.viewers.ownsFullScreen()).toBe(false);
  });

  it.each([['before', false], ['once', true]])('on macOS never takes as the page\'s a fullscreen the user started, still animating when the page entered its own, %s the window reads fullscreen', async (_name, full) => {
    h = setUp('darwin');
    const view = await shownMedia(h);
    h.window.toggleFullScreen();
    h.window.screen.full = full;
    view.webContents.emit('enter-html-full-screen');
    expect(view.bounds).toEqual(WHOLE);
    h.window.endTransition();
    view.webContents.emit('leave-html-full-screen');
    expect(view.bounds).toEqual(CARD);
    expect(h.window.setFullScreen).not.toHaveBeenCalled();
    expect(h.viewers.ownsFullScreen()).toBe(false);
  });
});

describe('a PDF tab\'s view', () => {
  it('starts as a PDF at page 0 of 0, fit width, and then shows what its page reports', async () => {
    h.documents.set('a', pdf('a'));
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'a', format: 'pdf' }], 't1');
    h.viewers.setBounds({ tabId: 't1', bounds: CARD, radius: 8 });
    await flush();
    const [view] = views(h);
    expect(h.viewers.state('t1')).toEqual({ kind: 'pdf', status: 'loading', disk: 'current', page: 0, pages: 0, zoom: 'fit-width', percent: 0, rotation: 0, loadedPercent: 0, find: null, filled: false, sizeBytes: 1_234_567 });
    expect(view!.getVisible()).toBe(false);
    pdfReport(view!, { state: 'loading', page: 0, pages: 0, percent: 0, zoom: 'fit-width', rotation: 0, loadedPercent: 38, find: null });
    expect(h.viewers.state('t1')).toMatchObject({ status: 'loading', loadedPercent: 38 });
    pdfReport(view!);
    expect(view!.getVisible()).toBe(true);
    expect(h.viewers.state('t1')).toEqual({ kind: 'pdf', status: 'ready', disk: 'current', page: 4, pages: 120, zoom: 'percent', percent: 125, rotation: 90, loadedPercent: 100, find: { current: 3, total: 17 }, filled: false, sizeBytes: 1_234_567 });
    pdfReport(view!, { state: 'password', page: 0, pages: 0, percent: 0, find: null });
    expect(h.viewers.state('t1').status).toBe('password');
    expect(view!.getVisible()).toBe(false);
  });

  it('serves the PDF page, and an offline placeholder of a PDF tab reads as a PDF tab', async () => {
    h.documents.set('a', pdf('a', 'lease-agreement.pdf'));
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'a', format: 'pdf' }], 't1');
    await flush();
    const html = await (await h.viewers.handle(new Request(`damocles-viewer://${h.built[0]}/`))).text();
    expect(html).toContain('<script type="module" src="/assets/pdf.js"></script>');
    h.documents.set('p', { id: 'p', kind: 'offline', location: pdf('x').location, name: 'x.pdf' });
    h.viewers.viewerTabsChanged([{ tabId: 't2', documentId: 'p', format: 'pdf' }], 't2');
    expect(h.viewers.state('t2')).toMatchObject({ kind: 'pdf', status: 'offline', page: 0, zoom: 'fit-width' });
  });

  it('is built again at page 1, fit width: a rebuilt view gets no command and keeps no report', async () => {
    h.documents.set('a', pdf('a'));
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'a', format: 'pdf' }], 't1');
    await flush();
    pdfReport(views(h)[0]!);
    await h.viewers.action({ tabId: 't1', action: 'reload' });
    await flush();
    expect(h.viewers.state('t1')).toMatchObject({ status: 'loading', page: 0, zoom: 'fit-width', find: null });
    expect(sent(views(h)[0]!)).toEqual([]);
  });

  it('never pauses a PDF page when its file changes', async () => {
    const document = pdf('a');
    h.documents.set('a', document);
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'a', format: 'pdf' }], 't1');
    await flush();
    document.disk = 'changed';
    h.emit({ documentId: 'a', content: false });
    expect(sent(views(h)[0]!)).toEqual([]);
    expect(h.viewers.state('t1').disk).toBe('changed');
  });
});

describe('a PDF tab\'s filled fields', () => {
  const live = (view: FakeView) => h.viewers.viewOf(contentsOf(view))!;

  it('mark the tab filled on an edit, from a report or the form of one the rate refused, and stay through an unedited report', async () => {
    const { a, b } = await threeTabs();
    pdfReport(a, { form: 'edited' });
    expect(h.viewers.filled('t1')).toBe(true);
    expect(h.viewers.state('t1')).toMatchObject({ filled: true });
    pdfReport(a, { form: 'filled' });
    expect(h.viewers.filled('t1')).toBe(true);
    pdfReport(b);
    h.viewers.reportForm(live(b), 'edited', undefined);
    expect(h.viewers.filledTabs()).toEqual(['t1', 't2']);
  });

  it('are never dropped to make room past the cap, nor by a reconnect or a rename', async () => {
    const remote = { ...pdf('r', 'form.pdf'), location: { ...pdf('r', 'form.pdf').location, projectKey: REMOTE_KEY } };
    h.documents.set('r', remote);
    const tabs = [{ tabId: 'tr', documentId: 'r', format: 'pdf' as const }, ...Array.from({ length: MAX_LIVE_VIEWER_VIEWS + 1 }, (_, index) => ({ tabId: `t${index}`, documentId: `d${index}`, format: 'media' as const }))];
    for (let index = 0; index <= MAX_LIVE_VIEWER_VIEWS; index++) h.documents.set(`d${index}`, media(`d${index}`));
    h.viewers.viewerTabsChanged(tabs, 'tr');
    await flush();
    const [view] = views(h);
    pdfReport(view!, { form: 'edited' });
    for (const tab of tabs.slice(1)) {
      h.viewers.viewerTabsChanged(tabs, tab.tabId);
      await flush();
    }
    expect(views(h)).toContain(view);
    h.offline = true;
    h.viewers.connectionsChanged();
    h.offline = false;
    h.viewers.connectionsChanged();
    await flush();
    remote.name = 'renamed.pdf';
    h.emit({ documentId: 'r', content: false });
    expect(view!.webContents.close).not.toHaveBeenCalled();
    expect(h.viewers.filled('tr')).toBe(true);
  });

  it('are lost with a crashed view, which warns', async () => {
    const { a } = await threeTabs();
    pdfReport(a, { form: 'edited' });
    a.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(h.warnings).toEqual(['The view of lease-agreement.pdf stopped, so its filled fields were lost.']);
    expect(h.viewers.filled('t1')).toBe(false);
  });

  it('keep the original from the first edit, then serve the view from it alone after the file goes', async () => {
    h.file = new Uint8Array(1_234_567).map((_byte, at) => at % 251);
    const document = pdf('a', 'lease-agreement.pdf');
    h.documents.set('a', document);
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'a', format: 'pdf' }], 't1');
    await flush();
    const [view] = views(h);
    expect(h.viewers.state('t1')).not.toHaveProperty('original');
    const whole = kept('t1');
    pdfReport(view!, { form: 'edited' });
    expect(h.viewers.state('t1')).toMatchObject({ original: 'keeping' });
    await whole;
    expect(await fs.readdir(h.snapshotDir)).toHaveLength(1);
    h.file = undefined;
    h.read = { ok: false, reason: 'deleted' };
    document.disk = 'deleted';
    const response = await h.viewers.handle(new Request(`damocles-viewer://${h.built[0]}/file`, { headers: { range: 'bytes=10-19' } }));
    expect(response.status).toBe(206);
    expect([...new Uint8Array(await response.arrayBuffer())]).toEqual(Array.from({ length: 10 }, (_v, at) => (10 + at) % 251));
    expect(h.viewers.filled('t1')).toBe(true);
  });

  it('turn lost when the original changes before it is kept: the marker goes and Save a copy is refused', async () => {
    h.file = new Uint8Array(1_234_567 + 1);
    h.documents.set('a', pdf('a', 'lease-agreement.pdf'));
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'a', format: 'pdf' }], 't1');
    await flush();
    const lost = new Promise<void>((resolve) => {
      h.onChanged = () => {
        if ((h.viewers.state('t1') as { original?: string }).original === 'lost') resolve();
      };
    });
    pdfReport(views(h)[0]!, { form: 'edited' });
    await lost;
    expect(h.viewers.filled('t1')).toBe(false);
    expect(h.viewers.filledTabs()).toEqual([]);
    expect(h.viewers.activeCopyable()).toBe(false);
    await expect(h.viewers.saveCopy('t1')).rejects.toThrow('changed on disk');
    await expect(h.viewers.action({ tabId: 't1', action: { kind: 'save-copy' } })).rejects.toThrow('changed on disk');
    expect(await fs.readdir(h.snapshotDir)).toEqual([]);
  });

  it('send a filled view read-again when its host is back, never rebuilding it, and drop its original with the view', async () => {
    h.file = new Uint8Array(1_234_567);
    const remote = { ...pdf('r', 'form.pdf'), location: { ...pdf('r', 'form.pdf').location, projectKey: REMOTE_KEY } };
    h.documents.set('r', remote);
    h.viewers.viewerTabsChanged([{ tabId: 'tr', documentId: 'r', format: 'pdf' }], 'tr');
    await flush();
    const [view] = views(h);
    const whole = kept('tr');
    pdfReport(view!, { form: 'edited' });
    await whole;
    h.offline = true;
    h.viewers.connectionsChanged();
    expect(h.viewers.state('tr').status).toBe('ready');
    h.offline = false;
    h.viewers.connectionsChanged();
    expect(sent(view!)).toEqual([[VIEWER_COMMAND_CHANNEL, { kind: 'read-again' }]]);
    expect(h.built).toHaveLength(1);
    h.viewers.viewerTabsChanged([], null);
    await Promise.all(h.joined);
    expect(await fs.readdir(h.snapshotDir)).toEqual([]);
  });

  it('leave read error once the view reads again after its host is back, and not before', async () => {
    const remote = { ...pdf('r', 'form.pdf'), location: { ...pdf('r', 'form.pdf').location, projectKey: REMOTE_KEY } };
    h.documents.set('r', remote);
    h.viewers.viewerTabsChanged([{ tabId: 'tr', documentId: 'r', format: 'pdf' }], 'tr');
    h.viewers.setBounds({ tabId: 'tr', bounds: CARD, radius: 8 });
    await flush();
    const [view] = views(h);
    pdfReport(view!);
    expect((await fileOf(h.built[0]!, { range: 'bytes=0-9' })).status).toBe(500);
    expect(h.viewers.state('tr').status).toBe('readError');
    h.file = new Uint8Array(1_234_567);
    const whole = kept('tr');
    pdfReport(view!, { form: 'edited' });
    await whole;
    // a read that works without a read-again leaves the range the page failed to read unread
    expect((await fileOf(h.built[0]!, { range: 'bytes=0-9' })).status).toBe(206);
    expect(h.viewers.state('tr').status).toBe('readError');
    h.offline = true;
    h.viewers.connectionsChanged();
    h.offline = false;
    h.viewers.connectionsChanged();
    expect(sent(view!)).toEqual([[VIEWER_COMMAND_CHANNEL, { kind: 'read-again' }]]);
    expect(h.viewers.state('tr').status).toBe('readError');
    expect((await fileOf(h.built[0]!, { range: 'bytes=0-9' })).status).toBe(206);
    expect(h.viewers.state('tr').status).toBe('ready');
    expect(view!.getVisible()).toBe(true);
    expect(h.built).toHaveLength(1);
  });

  it('go with every view at dispose, which drops each kept original and stops following the documents', async () => {
    h.file = new Uint8Array(1_234_567);
    const { a, b, m } = await threeTabs();
    const whole = kept('t1');
    pdfReport(a, { form: 'edited' });
    await whole;
    expect(h.listeners).toHaveLength(1);
    h.viewers.dispose();
    for (const view of [a, b, m]) expect(view.webContents.close).toHaveBeenCalled();
    expect(h.listeners).toEqual([]);
    expect(h.viewers.filledTabs()).toEqual([]);
    await Promise.all(h.joined);
    expect(await fs.readdir(h.snapshotDir)).toEqual([]);
  });

  it('send a filled copy\'s request to that view alone, and a gone view fails it', async () => {
    const { a, b } = await threeTabs();
    pdfReport(a, { form: 'edited' });
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'file-viewers-'));
    h.saveTo = path.join(folder, 'copy.pdf');
    const requested = new Promise<string>((resolve) => {
      (a.webContents.send as ReturnType<typeof vi.fn>).mockImplementation((_channel: string, command: { kind: string; requestId: string }) => {
        if (command.kind === 'copy') resolve(command.requestId);
      });
    });
    const outcome = h.viewers.saveCopy('t1');
    const requestId = await requested;
    expect(sent(b)).toEqual([]);
    expect(live(a).copies.has(requestId)).toBe(true);
    expect(h.viewers.state('t1')).toMatchObject({ copy: { kind: 'filled', phase: 'loading' } });
    a.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(await outcome).toBe('failed');
    expect(h.viewers.state('t1')).not.toHaveProperty('copy');
    expect(await fs.readdir(folder)).toEqual([]);
    await fs.rm(folder, { recursive: true, force: true });
  });
});

describe('Reload and Retry of a PDF tab', () => {
  const live = (view: FakeView) => h.viewers.viewOf(contentsOf(view))!;
  const RELOAD_QUESTION: MessageQuestion = {
    severity: 'warning',
    message: 'Do you want to save a copy of lease-agreement.pdf with the filled fields?',
    detail: 'The original file never changes. The filled fields are lost if you don\'t save a copy.',
    actions: ['Save a Copy…', 'Reload Anyway'],
    cancelLabel: 'Cancel',
    defaultAction: 0,
  };
  const CASES = [['Reload', false], ['Retry', true]] as const;

  // The shown PDF tab, its fields edited and its original kept; for Retry a read failed first, so the tab shows its read error.
  async function pdfTab(retry: boolean, filled = true): Promise<FakeView> {
    h.documents.set('a', pdf('a', 'lease-agreement.pdf'));
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'a', format: 'pdf' }], 't1');
    await flush();
    const [view] = views(h);
    pdfReport(view!);
    if (retry) expect((await fileOf(h.built[0]!)).status).toBe(500);
    h.file = new Uint8Array(1_234_567).fill(0x25);
    if (filled) {
      const whole = kept('t1');
      pdfReport(view!, { form: 'edited' });
      await whole;
    }
    expect(h.viewers.state('t1').status).toBe(retry ? 'readError' : 'ready');
    return view!;
  }

  const reloaded = (view: FakeView): void => {
    expect(h.repinned).toEqual(['a']);
    expect(view.webContents.close).toHaveBeenCalled();
    expect(h.built).toHaveLength(2);
    expect(h.viewers.state('t1').status).toBe('loading');
    expect(h.viewers.filled('t1')).toBe(false);
  };

  const unchanged = (view: FakeView): void => {
    expect(h.repinned).toEqual([]);
    expect(view.webContents.close).not.toHaveBeenCalled();
    expect(h.built).toHaveLength(1);
    expect(h.viewers.filled('t1')).toBe(true);
  };

  it.each(CASES)('%s with no filled fields builds the view again at once, asking nothing', async (_name, retry) => {
    const view = await pdfTab(retry, false);
    await h.viewers.action({ tabId: 't1', action: 'reload' });
    await flush();
    expect(h.questions).toEqual([]);
    expect(h.repinned).toEqual(['a']);
    expect(view.webContents.close).toHaveBeenCalled();
    expect(h.built).toHaveLength(2);
  });

  it.each(CASES)('%s with filled fields asks the close question, and Cancel keeps the view and its fields', async (_name, retry) => {
    const view = await pdfTab(retry);
    h.answer = undefined;
    await h.viewers.action({ tabId: 't1', action: 'reload' });
    expect(h.questions).toEqual([RELOAD_QUESTION]);
    unchanged(view);
  });

  it.each(CASES)('%s with filled fields, then Reload Anyway, drops them and builds the view again', async (_name, retry) => {
    const view = await pdfTab(retry);
    h.answer = 1;
    await h.viewers.action({ tabId: 't1', action: 'reload' });
    await flush();
    expect(h.questions).toEqual([RELOAD_QUESTION]);
    reloaded(view);
  });

  it.each(CASES)('%s with filled fields, then Save a Copy…, reloads once the copy holding them is saved', async (_name, retry) => {
    const view = await pdfTab(retry);
    h.answer = 0;
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'file-viewers-'));
    h.saveTo = path.join(folder, 'copy.pdf');
    const requested = new Promise<string>((resolve) => {
      (view.webContents.send as ReturnType<typeof vi.fn>).mockImplementation((_channel: string, command: { kind: string; requestId: string }) => {
        if (command.kind === 'copy') resolve(command.requestId);
      });
    });
    const reloading = h.viewers.action({ tabId: 't1', action: 'reload' });
    const requestId = await requested;
    expect(h.repinned).toEqual([]);
    await h.viewers.copyChunk(live(view), requestId, new TextEncoder().encode('%PDF-1.7\n'), 'copy');
    // pdf.js marks the form saved, and the preload sends that report before the copy's end
    pdfReport(view, { form: 'filled' });
    await h.viewers.copyEnd(live(view), requestId, 'copy');
    await reloading;
    await flush();
    expect(h.questions).toEqual([RELOAD_QUESTION]);
    expect(await fs.readFile(h.saveTo, 'utf8')).toBe('%PDF-1.7\n');
    reloaded(view);
    await fs.rm(folder, { recursive: true, force: true });
  });

  it.each(CASES)('%s with filled fields, then Save a Copy… cancelled in its dialog, keeps the view', async (_name, retry) => {
    const view = await pdfTab(retry);
    h.answer = 0;
    h.saveTo = undefined;
    await h.viewers.action({ tabId: 't1', action: 'reload' });
    expect(h.questions).toEqual([RELOAD_QUESTION]);
    unchanged(view);
  });
});

describe('a PDF tab\'s print', () => {
  const live = (view: FakeView) => h.viewers.viewOf(contentsOf(view))!;
  const printRequest = (view: FakeView): string | undefined => (sent(view).map(([, command]) => command) as Array<{ kind: string; requestId?: string }>).find((command) => command.kind === 'print')?.requestId;
  const pdfBytes = (): Uint8Array => new TextEncoder().encode('%PDF-1.7\n');

  it('asks that tab\'s view alone for a print copy, shows its band, pipes the copy to the print host and ends when the dialog closed', async () => {
    const { a, b } = await threeTabs();
    pdfReport(a, { printPermission: 'allowed' });
    expect(h.viewers.state('t1')).toMatchObject({ printPermission: 'allowed' });
    const outcome = h.viewers.print('t1');
    await flush();
    const requestId = printRequest(a)!;
    expect(printRequest(b)).toBeUndefined();
    expect(live(a).copies.purpose(requestId)).toBe('print');
    expect(h.viewers.state('t1')).toMatchObject({ print: { phase: 'loading', bytesTotal: 1_234_567 } });
    pdfReport(a, { printPermission: 'allowed', printPages: { done: 2, total: 120 } });
    expect(h.viewers.state('t1')).toMatchObject({ print: { phase: 'preparing', pagesDone: 2, pagesTotal: 120 } });
    await h.viewers.copyChunk(live(a), requestId, pdfBytes(), 'print');
    await h.viewers.copyEnd(live(a), requestId, 'print');
    expect(h.hosts).toHaveLength(1);
    expect(h.hosts[0]!.sent).toEqual([{ t: 'chunk', bytes: pdfBytes() }, { t: 'end' }]);
    expect(h.viewers.state('t1')).toMatchObject({ print: { phase: 'opening' } });
    h.hosts[0]!.tell({ t: 'ended', outcome: 'printed', reason: '' });
    expect(await outcome).toBe('printed');
    expect(h.viewers.state('t1')).not.toHaveProperty('print');
  });

  it('is refused for a PDF that allows no printing, from a report or one the rate refused, and for a media tab', async () => {
    const { a, b } = await threeTabs();
    pdfReport(a, { printPermission: 'forbidden' });
    await expect(h.viewers.print('t1')).rejects.toThrow('The PDF does not allow printing');
    expect(h.viewers.activePrintable()).toBe(false);
    pdfReport(b);
    h.viewers.reportForm(live(b), 'none', 'forbidden');
    expect(h.viewers.state('t2')).toMatchObject({ printPermission: 'forbidden' });
    await expect(h.viewers.print('t2')).rejects.toThrow('The PDF does not allow printing');
    await expect(h.viewers.print('t3')).rejects.toThrow('The tab has no PDF to print');
    expect(sent(a).some(([, command]) => (command as { kind: string }).kind === 'print')).toBe(false);
    expect(h.hosts).toEqual([]);
  });

  it('never runs beside a Save a copy of the same tab, either way round', async () => {
    const { a } = await threeTabs();
    pdfReport(a, { printPermission: 'low-quality' });
    expect(h.viewers.activePrintable()).toBe(true);
    const printing = h.viewers.print('t1');
    await flush();
    await expect(h.viewers.saveCopy('t1')).rejects.toThrow('The PDF is being printed');
    await h.viewers.action({ tabId: 't1', action: { kind: 'cancel-print' } });
    expect(await printing).toBe('cancelled');
    expect(h.hosts[0]!.kill).toHaveBeenCalled();
    h.saveTo = undefined;
    let choose!: () => void;
    const choosing = new Promise<void>((resolve) => { choose = resolve; });
    h.onChanged = () => choose();
    const copying = h.viewers.saveCopy('t1');
    await choosing;
    h.onChanged = undefined;
    expect(h.viewers.activePrintable()).toBe(false);
    await expect(h.viewers.print('t1')).rejects.toThrow('A copy of the PDF is being saved');
    expect(await copying).toBe('cancelled');
  });

  it('refuses a failed copy\'s Try Again once a print started, saying why and opening no Save dialog', async () => {
    const { a } = await threeTabs();
    pdfReport(a);
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'file-viewers-'));
    h.saveTo = path.join(folder, 'copy.pdf');
    let tryAgain!: (index: number) => void;
    h.toastAnswer = new Promise((resolve) => { tryAgain = resolve; });
    expect(await h.viewers.saveCopy('t1')).toBe('failed');
    const printing = h.viewers.print('t1');
    await flush();
    tryAgain(0);
    await vi.waitFor(() => expect(h.notified).toHaveLength(2));
    expect(h.notified[1]).toEqual(['error', 'Couldn\'t save a copy of lease-agreement.pdf. It is being printed. Try again once the print ends.', []]);
    expect(h.dialogs).toHaveLength(1);
    expect(h.viewers.state('t1')).not.toHaveProperty('copy');
    await h.viewers.action({ tabId: 't1', action: { kind: 'cancel-print' } });
    expect(await printing).toBe('cancelled');
    await fs.rm(folder, { recursive: true, force: true });
  });

  it.runIf(process.platform === 'win32')('knows a PDF reached through a WSL distro\'s drive mount by its drive path, so a copy never replaces it', async () => {
    h.localPathOf = (location) => `\\\\wsl.localhost\\NoSuchDistro\\mnt\\c\\${location.path.slice(3)}`;
    const { a } = await threeTabs();
    pdfReport(a);
    h.saveTo = 'C:\\work\\lease-agreement.pdf';
    expect(await h.viewers.saveCopy('t1')).toBe('cancelled');
    expect(h.dialogs).toEqual(['C:\\work\\lease-agreement copy.pdf']);
    expect(h.questions).toEqual([expect.objectContaining({ message: 'A copy can\'t replace the PDF it was made from.' })]);
  });

  it('takes Save As in the active tab only as its toolbar takes Save a copy: shown ready, with no print or copy under way', async () => {
    const { a } = await threeTabs();
    expect(h.viewers.activeCopyable()).toBe(false);
    pdfReport(a);
    expect(h.viewers.activeCopyable()).toBe(true);
    const printing = h.viewers.print('t1');
    await flush();
    expect(h.viewers.activeCopyable()).toBe(false);
    await h.viewers.action({ tabId: 't1', action: { kind: 'cancel-print' } });
    expect(await printing).toBe('cancelled');
    expect(h.viewers.activeCopyable()).toBe(true);
    h.saveTo = undefined;
    let choose!: () => void;
    const choosing = new Promise<void>((resolve) => { choose = resolve; });
    h.onChanged = () => choose();
    const copying = h.viewers.saveCopy('t1');
    await choosing;
    h.onChanged = undefined;
    expect(h.viewers.activeCopyable()).toBe(false);
    expect(await copying).toBe('cancelled');
    expect(h.viewers.activeCopyable()).toBe(true);
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'a', format: 'pdf' }, { tabId: 't2', documentId: 'b', format: 'pdf' }, { tabId: 't3', documentId: 'm', format: 'media' }], 't3');
    expect(h.viewers.activeCopyable()).toBe(false);
  });

  it('fails with a danger toast when its file changes on disk while the view still loads it', async () => {
    const { a } = await threeTabs();
    pdfReport(a);
    const outcome = h.viewers.print('t1');
    await flush();
    (h.documents.get('a') as ViewerDocument).disk = 'changed';
    h.emit({ documentId: 'a', content: false });
    expect(await outcome).toBe('failed');
    expect(h.errors).toEqual(['Couldn\'t print lease-agreement.pdf. It changed on disk before all of it loaded.']);
    expect(h.hosts[0]!.kill).toHaveBeenCalled();
  });

  it('fails with a danger toast when the view goes before the copy is ready', async () => {
    const { a } = await threeTabs();
    pdfReport(a);
    const outcome = h.viewers.print('t1');
    await flush();
    a.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    expect(await outcome).toBe('failed');
    expect(h.errors).toEqual(['Couldn\'t print lease-agreement.pdf. The PDF view closed before it was ready to print.']);
    expect(h.hosts[0]!.kill).toHaveBeenCalled();
  });
});

describe('a PDF command', () => {
  it('goes to that tab\'s view alone', async () => {
    const { a, b, m } = await threeTabs();
    await h.viewers.action({ tabId: 't2', action: { kind: 'goto', page: 5 } });
    expect(sent(b)).toEqual([[VIEWER_COMMAND_CHANNEL, { kind: 'goto', page: 5 }]]);
    expect(sent(a)).toEqual([]);
    expect(sent(m)).toEqual([]);
  });

  it('is refused for a media tab, a tab with no live view and an unknown tab, with fixed text', async () => {
    const { a, b, m } = await threeTabs();
    await expect(h.viewers.action({ tabId: 't3', action: { kind: 'rotate' } })).rejects.toThrow('The tab has no PDF view to take the command');
    await expect(h.viewers.action({ tabId: 'nope', action: { kind: 'rotate' } })).rejects.toThrow('Unknown viewer tab');
    a.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    await expect(h.viewers.action({ tabId: 't1', action: { kind: 'rotate' } })).rejects.toThrow('The tab has no PDF view to take the command');
    for (const view of [a, b, m]) expect(sent(view)).toEqual([]);
  });

  it('from a menu key goes to the active PDF tab\'s view only', async () => {
    const { a, b, m } = await threeTabs();
    h.viewers.activeCommand({ kind: 'zoom', zoom: 'fit-width' });
    expect(sent(a)).toEqual([[VIEWER_COMMAND_CHANNEL, { kind: 'zoom', zoom: 'fit-width' }]]);
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'a', format: 'pdf' }, { tabId: 't2', documentId: 'b', format: 'pdf' }, { tabId: 't3', documentId: 'm', format: 'media' }], 't3');
    h.viewers.activeCommand({ kind: 'zoom', zoom: 'in' });
    expect(sent(m)).toEqual([]);
    expect(sent(b)).toEqual([]);
    expect(sent(a)).toHaveLength(1);
  });
});

describe('a password', () => {
  it('goes only to the view of the tab it was typed for, and only while its page asks for one', async () => {
    const { a, b, m } = await threeTabs();
    const password = { kind: 'password' as const, password: SENTINEL };
    await expect(h.viewers.action({ tabId: 't1', action: password })).rejects.toThrow('The PDF did not ask for a password');
    pdfReport(a, { state: 'password', page: 0, pages: 0, percent: 0, find: null });
    pdfReport(b, { state: 'password', page: 0, pages: 0, percent: 0, find: null });
    await h.viewers.action({ tabId: 't1', action: password });
    expect(sent(a)).toEqual([[VIEWER_COMMAND_CHANNEL, password]]);
    expect(sent(b)).toEqual([]);
    expect(sent(m)).toEqual([]);
    pdfReport(a, { state: 'wrong-password', page: 0, pages: 0, percent: 0, find: null });
    await h.viewers.action({ tabId: 't1', action: { kind: 'password', password: 'second' } });
    expect(sent(a)).toHaveLength(2);
    await expect(h.viewers.action({ tabId: 't3', action: password })).rejects.toThrow('The tab has no PDF view to take the command');
    expect(sent(m)).toEqual([]);
  });

  it('reaches the view built for its tab in the next window after the window closed while the PDF asked for one', async () => {
    h.documents.set('a', pdf('a'));
    h.documents.set('b', pdf('b'));
    const tabs = [{ tabId: 't1', documentId: 'a', format: 'pdf' as const }, { tabId: 't2', documentId: 'b', format: 'pdf' as const }];
    h.viewers.viewerTabsChanged(tabs, 't2');
    await flush();
    h.viewers.viewerTabsChanged(tabs, 't1');
    await flush();
    const [b, a] = views(h);
    pdfReport(a!, { state: 'wrong-password', page: 0, pages: 0, percent: 0, find: null });
    b!.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
    h.viewers.detach();
    expect(a!.webContents.close).toHaveBeenCalled();
    const next = fakeWindow(1600);
    h.viewers.attach(next as never, vi.fn());
    await flush();
    const [rebuilt] = next.children as FakeView[];
    expect(h.built).toHaveLength(3);
    expect(h.viewers.tokenOf(rebuilt!.webContents.id)).toBe(h.built[2]);
    pdfReport(rebuilt!, { state: 'password', page: 0, pages: 0, percent: 0, find: null });
    await h.viewers.action({ tabId: 't1', action: { kind: 'password', password: SENTINEL } });
    expect(sent(rebuilt!)).toEqual([[VIEWER_COMMAND_CHANNEL, { kind: 'password', password: SENTINEL }]]);
    // a tab whose page failed keeps its read error card until Retry
    h.viewers.viewerTabsChanged(tabs, 't2');
    await flush();
    expect(h.built).toHaveLength(3);
    expect(h.viewers.state('t2').status).toBe('readError');
  });

  it('is kept nowhere: a view built after it gets none, and no log, state or error holds it', async () => {
    const { a } = await threeTabs();
    pdfReport(a, { state: 'password', page: 0, pages: 0, percent: 0, find: null });
    await h.viewers.action({ tabId: 't1', action: { kind: 'password', password: SENTINEL } });
    await h.viewers.action({ tabId: 't1', action: 'reload' });
    await flush();
    const rebuilt = views(h).find((view) => h.viewers.viewOf(contentsOf(view))?.fileName === 'lease-agreement.pdf')!;
    expect(rebuilt).not.toBe(a);
    expect(sent(rebuilt)).toEqual([]);
    const errors: string[] = [];
    for (const tabId of ['t1', 't2', 't3', 'nope']) await h.viewers.action({ tabId, action: { kind: 'password', password: SENTINEL } }).catch((err: Error) => errors.push(err.message));
    expect(JSON.stringify([h.logs, errors, ['t1', 't2', 't3'].map((tabId) => h.viewers.state(tabId))])).not.toContain(SENTINEL);
  });
});

describe('a link\'s gesture grant', () => {
  async function shownPdf(): Promise<FakeView> {
    h.documents.set('a', pdf('a'));
    h.viewers.viewerTabsChanged([{ tabId: 't1', documentId: 'a', format: 'pdf' }], 't1');
    h.viewers.setBounds({ tabId: 't1', bounds: CARD, radius: 8 });
    await flush();
    const [view] = views(h);
    pdfReport(view!);
    return view!;
  }
  const grantOf = (view: FakeView) => h.viewers.viewOf(contentsOf(view))!.grant;
  const key = (code: string, type: 'keyDown' | 'keyUp', modifiers: Partial<Record<'control' | 'alt' | 'meta' | 'shift' | 'isComposing', boolean>> = {}) => ({ type, code, control: false, alt: false, meta: false, shift: false, isComposing: false, ...modifiers });

  it.each<[string, string, unknown]>([
    ['a left button release', 'before-mouse-event', { type: 'mouseUp', button: 'left' }],
    ['Enter going down', 'before-input-event', key('Enter', 'keyDown')],
    ['NumpadEnter going down', 'before-input-event', key('NumpadEnter', 'keyDown')],
    ['Space coming up', 'before-input-event', key('Space', 'keyUp')],
  ])('is held after %s main saw in the shown view', async (_name, event, input) => {
    const view = await shownPdf();
    view.webContents.emit(event, {}, input);
    expect(grantOf(view).take()).toBe(true);
  });

  it.each<[string, string, unknown]>([
    ['Space going down', 'before-input-event', key('Space', 'keyDown')],
    ['Ctrl+Enter', 'before-input-event', key('Enter', 'keyDown', { control: true })],
    ['Alt+Enter', 'before-input-event', key('Enter', 'keyDown', { alt: true })],
    ['Meta+Enter', 'before-input-event', key('Enter', 'keyDown', { meta: true })],
    ['a composing Enter', 'before-input-event', key('Enter', 'keyDown', { isComposing: true })],
    ['a right button release', 'before-mouse-event', { type: 'mouseUp', button: 'right' }],
    ['a middle button release', 'before-mouse-event', { type: 'mouseUp', button: 'middle' }],
    ['a left button press alone', 'before-mouse-event', { type: 'mouseDown', button: 'left' }],
  ])('is not held after %s', async (_name, event, input) => {
    const view = await shownPdf();
    view.webContents.emit(event, {}, input);
    expect(grantOf(view).take()).toBeUndefined();
  });

  it('ends on blur, on a navigation and when the view hides', async () => {
    const view = await shownPdf();
    const click = (): void => void view.webContents.emit('before-mouse-event', {}, { type: 'mouseUp', button: 'left' });
    click();
    view.webContents.emit('blur');
    expect(grantOf(view).take()).toBeUndefined();
    click();
    view.webContents.emit('did-start-navigation', { url: 'x', isMainFrame: true, isSameDocument: true });
    expect(grantOf(view).take()).toBeUndefined();
    click();
    view.webContents.emit('did-navigate', {}, 'x', 200);
    expect(grantOf(view).take()).toBeUndefined();
    click();
    pdfReport(view, { state: 'password', page: 0, pages: 0, percent: 0, find: null });
    expect(view.getVisible()).toBe(false);
    expect(grantOf(view).take()).toBeUndefined();
    view.webContents.emit('before-mouse-event', {}, { type: 'mouseUp', button: 'left' });
    expect(grantOf(view).take()).toBeUndefined();
  });

  it('is never granted in a view that is not the shown tab\'s', async () => {
    const { b } = await threeTabs();
    expect(b.getVisible()).toBe(false);
    b.webContents.emit('before-mouse-event', {}, { type: 'mouseUp', button: 'left' });
    b.webContents.emit('before-input-event', {}, key('Enter', 'keyDown'));
    expect(grantOf(b).take()).toBeUndefined();
  });

  it.each<[NodeJS.Platform, true | undefined]>([['darwin', undefined], ['win32', true], ['linux', true]])('on %s a Control+click grants %s (macOS reads it as a context click)', async (platform, granted) => {
    h = setUp(platform);
    const view = await shownPdf();
    view.webContents.emit('before-mouse-event', {}, { type: 'mouseUp', button: 'left', modifiers: ['control'] });
    expect(grantOf(view).take()).toBe(granted);
  });
});
