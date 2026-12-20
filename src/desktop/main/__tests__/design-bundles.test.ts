import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writeZip } from '../../../core/bundles/zip-write';
import type { DesignPagesProgress, DesignVersionList } from '../../../shared/types/bundles';
import type { DesignExportState } from '../../preload/overlay-channels';
import type { BundleChat } from '../artifacts/artifact-bundles';
import { ArtifactTransfer } from '../artifacts/artifact-transfer';
import type { DesignExportRequest } from '../artifacts/bundle-overlays';
import { DesignBundles, type DesignBundlesDeps } from '../design/design-bundles';
import { RenderRefused } from '../design/design-renderer-protocol';
import { PdfMergeLimit, type PdfMerge, type PdfMeta } from '../design/pdf-merge';

const DESIGN = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.design';
const TRANSFER = '0123456789abcdef0123456789abcdef';
const HOME = 'S1-home:0123456789ab';
const CART = 'S2-cart:0123456789ab';
const chat: BundleChat = { panelId: 'chat-1', authority: 'local' };
const remoteChat: BundleChat = { panelId: 'chat-2', authority: 'ssh:devbox' };
const LIST: DesignVersionList = {
  title: 'Dashboard redesign',
  versions: [
    { version: 1, finishedAt: 1, unavailable: { message: 'Finished before Damocles kept version files' } },
    { version: 3, finishedAt: 2, size: 4_000_000, decisions: 10, screens: 2, referencesSize: 0, references: 0, feedback: 0 },
    {
      version: 4, finishedAt: 3, size: 4_100_000, decisions: 11, screens: 2, referencesSize: 10, references: 1, feedback: 0,
      pages: { screens: [HOME, CART], sizes: [{ name: 'base', width: 390 }, { name: '', width: 1280 }], mainSize: 1280 },
    },
  ],
  screens: [{ id: HOME, stem: 'S1-home', title: 'Home', states: [] }, { id: CART, stem: 'S2-cart', title: 'Cart', states: ['empty', 'error'] }],
};

let dir: string;
let toasts: string[];
let ended: string[];
let states: DesignExportState[];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'damocles-design-bundles-'));
  toasts = [];
  ended = [];
  states = [];
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const t = (message: string, ...args: Array<string | number>): string => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));

/** The bytes core holds for the export, served in one chunk. */
let held: Uint8Array;

interface World {
  readonly bundles: DesignBundles;
  readonly deps: DesignBundlesDeps;
  // the open dialog's request, once main showed it
  readonly shown: () => Promise<DesignExportRequest>;
  // resolves once main closed the dialog
  readonly closed: () => Promise<void>;
  // the progress listeners main subscribed for the chat's core
  readonly progress: ((event: DesignPagesProgress) => void)[];
  // the dialog's own Escape
  readonly dismiss: () => void;
}

function setUp(overrides: Partial<DesignBundlesDeps> = {}): World {
  held = new TextEncoder().encode('PK design');
  let showRequest!: (request: DesignExportRequest) => void;
  const shownRequest = new Promise<DesignExportRequest>((resolve) => { showRequest = resolve; });
  let markClosed!: () => void;
  const closedDialog = new Promise<void>((resolve) => { markClosed = resolve; });
  let escape!: () => void;
  const progress: ((event: DesignPagesProgress) => void)[] = [];
  const deps: DesignBundlesDeps = {
    transfer: new ArtifactTransfer({ platform: process.platform, log: () => undefined }),
    served: () => true,
    pagesServed: () => true,
    versions: vi.fn(async () => LIST),
    exportStart: vi.fn(async () => ({ transferId: TRANSFER, size: held.byteLength, fileName: 'dashboard-redesign-v4.damocles-design' })),
    exportPages: vi.fn(async () => ({ transferId: TRANSFER, size: held.byteLength, fileName: 'dashboard-redesign-v4-html.zip' })),
    onPagesProgress: (_chat, listener) => {
      progress.push(listener);
      return { dispose: () => progress.splice(progress.indexOf(listener), 1) };
    },
    exportWire: () => ({ chunk: async () => ({ bytes: held }), end: async (id) => void ended.push(id) }),
    renderPng: vi.fn(async () => ({ png: new Uint8Array([0x89]), cut: false })),
    renderPdf: vi.fn(async () => ({ pdf: new TextEncoder().encode('%PDF-'), cssHeight: 900, cut: false })),
    mergePdf: () => {
      throw new Error('No PDF merge in this test');
    },
    showDialog: (request, signal) => new Promise((resolve) => {
      const close = (): void => {
        markClosed();
        resolve();
      };
      escape = close;
      signal.addEventListener('abort', close, { once: true });
      showRequest(request);
    }),
    pushState: (state) => void states.push(state),
    pickSavePath: vi.fn(async (name) => path.join(dir, name)),
    notify: async (_severity, message) => {
      toasts.push(message);
      return undefined;
    },
    hostName: (authority) => (authority === 'local' ? undefined : 'devbox'),
    updateServer: vi.fn(async () => undefined),
    t,
    language: () => 'en',
    render: (text) => text.message,
    log: () => undefined,
    ...overrides,
  };
  return { bundles: new DesignBundles(deps), deps, shown: () => shownRequest, closed: () => closedDialog, progress, dismiss: () => escape() };
}

const files = async (): Promise<string[]> => (await fs.readdir(dir)).sort();

describe('the design export dialog\'s bundle', () => {
  it('shows the dialog, saves the bundle at the path the Save dialog answered, follows it in the dialog, closes it and names it in the toast', async () => {
    const w = setUp();
    const exported = w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    expect(request).toMatchObject({ kind: 'designExport', title: 'Dashboard redesign', pageFormats: { available: true }, screens: [{ id: HOME, title: 'Home', states: [] }, { id: CART, title: 'Cart', states: ['empty', 'error'] }] });
    expect(await w.bundles.start({ requestId: request.requestId, format: 'bundle', version: 4, includeReferences: true })).toBe('started');
    await w.closed();
    await exported;
    const file = path.join(dir, 'dashboard-redesign-v4.damocles-design');
    expect(w.deps.pickSavePath).toHaveBeenCalledWith('dashboard-redesign-v4.damocles-design', { name: 'Damocles design bundle', extension: 'damocles-design' });
    expect(w.deps.exportStart).toHaveBeenCalledWith(chat, DESIGN, 4, true);
    expect(await fs.readFile(file, 'utf8')).toBe('PK design');
    expect(states).toEqual([
      { requestId: request.requestId, phase: 'building', file, built: 0, total: 2 },
      { requestId: request.requestId, phase: 'building', file, built: 2, total: 2 },
      { requestId: request.requestId, phase: 'saving', file },
    ]);
    expect(toasts).toEqual([`Exported Dashboard redesign v4 to dashboard-redesign-v4.damocles-design`]);
    expect(ended).toEqual([TRANSFER]);
  });

  it('builds a version without page facts with no count', async () => {
    const w = setUp();
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    await w.bundles.start({ requestId: request.requestId, format: 'bundle', version: 3, includeReferences: false });
    await w.closed();
    expect(states[0]).toEqual({ requestId: request.requestId, phase: 'building', file: path.join(dir, 'dashboard-redesign-v3.damocles-design') });
  });

  it('starts nothing when the Save dialog is dismissed and keeps the dialog open for another Go', async () => {
    const pickSavePath = vi.fn<DesignBundlesDeps['pickSavePath']>().mockResolvedValueOnce(undefined).mockImplementation(async (name) => path.join(dir, name));
    const w = setUp({ pickSavePath, versions: vi.fn(async () => ({ ...LIST, title: '../../Ünsafe \u202e title' })) });
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    expect(await w.bundles.start({ requestId: request.requestId, format: 'bundle', version: 4, includeReferences: false })).toBe('cancelled');
    expect(w.deps.exportStart).not.toHaveBeenCalled();
    // the file is named from the title main shows, never a name core sent
    expect(pickSavePath).toHaveBeenCalledWith('nsafe-u-202e-title-v4.damocles-design', expect.anything());
    expect(await w.bundles.start({ requestId: request.requestId, format: 'bundle', version: 4, includeReferences: false })).toBe('started');
    await w.closed();
  });

  it('refuses a second Go while an export runs, and a Go for a dialog that is not open', async () => {
    let release!: () => void;
    const w = setUp({ exportStart: vi.fn<DesignBundlesDeps['exportStart']>(() => new Promise((resolve) => { release = () => resolve({ transferId: TRANSFER, size: held.byteLength, fileName: 'x' }); })) });
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    await w.bundles.start({ requestId: request.requestId, format: 'bundle', version: 4, includeReferences: false });
    await expect(w.bundles.start({ requestId: request.requestId, format: 'bundle', version: 4, includeReferences: false })).rejects.toThrow('already runs');
    await expect(w.bundles.start({ requestId: 'another', format: 'bundle', version: 4, includeReferences: false })).rejects.toThrow('not open');
    await vi.waitFor(() => expect(release).toBeDefined());
    release();
    await w.closed();
  });
});

describe('the design export dialog\'s HTML', () => {
  it('builds the pages on the chat\'s core, follows each page it reports, and saves the zip', async () => {
    const w = setUp({
      exportPages: vi.fn(async (_chat, params) => {
        for (const listener of w.progress) {
          listener({ exportId: 'f'.repeat(32), built: 9, total: 9, page: 'Another export' });
          listener({ exportId: params.exportId, built: 1, total: 4, page: 'Home' });
          listener({ exportId: params.exportId, built: 4, total: 4, page: 'Cart' });
        }
        return { transferId: TRANSFER, size: held.byteLength, fileName: 'dashboard-redesign-v4-html.zip' };
      }),
    });
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    expect(await w.bundles.start({ requestId: request.requestId, format: 'html', version: 4, screens: [HOME, CART], includeStates: true })).toBe('started');
    await w.closed();
    const file = path.join(dir, 'dashboard-redesign-v4-html.zip');
    expect(w.deps.pickSavePath).toHaveBeenCalledWith('dashboard-redesign-v4-html.zip', { name: 'ZIP archive', extension: 'zip' });
    expect(w.deps.exportPages).toHaveBeenCalledWith(chat, { designId: DESIGN, version: 4, screens: [HOME, CART], includeStates: true, exportId: expect.stringMatching(/^[0-9a-f]{32}$/) }, expect.any(AbortSignal));
    expect(await fs.readFile(file, 'utf8')).toBe('PK design');
    expect(states.map(({ requestId: _id, ...state }) => state)).toEqual([
      { phase: 'building', file, built: 0, total: 4 },
      { phase: 'building', file, built: 1, total: 4, page: 'Home' },
      { phase: 'building', file, built: 4, total: 4, page: 'Cart' },
      { phase: 'saving', file },
    ]);
    expect(w.progress).toEqual([]);
    expect(toasts).toEqual([`Exported Dashboard redesign v4 to dashboard-redesign-v4-html.zip`]);
  });

  it('saves one ticked screen with no state pages as that page\'s own file, unzipped from core\'s export', async () => {
    const w = setUp();
    held = await writeZip([
      { name: 'dashboard-redesign-v4/index.html', bytes: new TextEncoder().encode('<ul></ul>') },
      { name: 'dashboard-redesign-v4/screens/S1-home.html', bytes: new TextEncoder().encode('<html>home</html>') },
    ]);
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    await w.bundles.start({ requestId: request.requestId, format: 'html', version: 4, screens: [HOME], includeStates: true });
    await w.closed();
    expect(w.deps.pickSavePath).toHaveBeenCalledWith('dashboard-redesign-v4-S1-home.html', { name: 'HTML page', extension: 'html' });
    expect(await fs.readFile(path.join(dir, 'dashboard-redesign-v4-S1-home.html'), 'utf8')).toBe('<html>home</html>');
    expect(await files()).toEqual(['dashboard-redesign-v4-S1-home.html']);
  });

  it('shows core\'s refusal in the dialog, naming the limit, and writes nothing', async () => {
    const w = setUp({ exportPages: vi.fn(async () => ({ refused: { message: 'These pages would make a zip larger than 100 MB, the most an HTML export holds.' } })) });
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    await w.bundles.start({ requestId: request.requestId, format: 'html', version: 4, screens: [HOME, CART], includeStates: false });
    await vi.waitFor(() => expect(states.at(-1)?.phase).toBe('failed'));
    expect(states.at(-1)).toEqual({ requestId: request.requestId, phase: 'failed', reason: 'These pages would make a zip larger than 100 MB, the most an HTML export holds.' });
    expect(toasts).toEqual([]);
    expect(await files()).toEqual([]);
    w.dismiss();
  });

  it('fails in the dialog and removes the temp file when the transfer breaks, naming the export, not the write', async () => {
    const w = setUp({ exportWire: () => ({ chunk: async () => undefined, end: async (id) => void ended.push(id) }) });
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    await w.bundles.start({ requestId: request.requestId, format: 'html', version: 4, screens: [HOME, CART], includeStates: false });
    await vi.waitFor(() => expect(states.at(-1)?.phase).toBe('failed'));
    expect(states.at(-1)).toMatchObject({ phase: 'failed', reason: 'The design could not be exported.' });
    expect(await files()).toEqual([]);
    expect(ended).toEqual([TRANSFER]);
    w.dismiss();
  });

  it('ends the build on core when the dialog\'s Cancel aborts it, closes the dialog, and saves nothing', async () => {
    let signal: AbortSignal | undefined;
    const w = setUp({ exportPages: vi.fn<DesignBundlesDeps['exportPages']>((_chat, _params, aborted) => new Promise((_resolve, reject) => {
      signal = aborted;
      aborted.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    })) });
    const exported = w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    await w.bundles.start({ requestId: request.requestId, format: 'html', version: 4, screens: [HOME, CART], includeStates: false });
    await vi.waitFor(() => expect(signal).toBeDefined());
    w.bundles.cancel(request.requestId);
    await w.closed();
    await exported;
    expect(signal!.aborted).toBe(true);
    expect(states.map((state) => state.phase)).toEqual(['building']);
    expect(toasts).toEqual([]);
    expect(await files()).toEqual([]);
  });

  it('ends a running export when the dialog closes another way', async () => {
    let signal: AbortSignal | undefined;
    const w = setUp({ exportPages: vi.fn<DesignBundlesDeps['exportPages']>((_chat, _params, aborted) => new Promise((_resolve, reject) => {
      signal = aborted;
      aborted.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    })) });
    const exported = w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    await w.bundles.start({ requestId: request.requestId, format: 'html', version: 4, screens: [HOME], includeStates: false });
    await vi.waitFor(() => expect(signal).toBeDefined());
    w.dismiss();
    await exported;
    expect(signal!.aborted).toBe(true);
  });

  it('starts nothing when the dialog went away while the Save dialog was up, as when its overlay crashed', async () => {
    let answer!: (filePath: string) => void;
    const pickSavePath = vi.fn<DesignBundlesDeps['pickSavePath']>(() => new Promise((resolve) => { answer = resolve; }));
    let crash!: (err: Error) => void;
    let showRequest!: (request: DesignExportRequest) => void;
    const shown = new Promise<DesignExportRequest>((resolve) => { showRequest = resolve; });
    const w = setUp({
      pickSavePath,
      showDialog: (request) => new Promise((_resolve, reject) => {
        crash = reject;
        showRequest(request);
      }),
    });
    const exported = w.bundles.exportDesign(chat, DESIGN);
    const request = await shown;
    const started = w.bundles.start({ requestId: request.requestId, format: 'html', version: 4, screens: [HOME], includeStates: false });
    await vi.waitFor(() => expect(pickSavePath).toHaveBeenCalled());
    crash(new Error('The overlay renderer is gone'));
    await exported;
    answer(path.join(dir, 'dashboard-redesign-v4-S1-home.html'));
    expect(await started).toBe('cancelled');
    expect(w.deps.exportPages).not.toHaveBeenCalled();
    expect(states).toEqual([]);
    expect(toasts).toEqual(['Could not export Dashboard redesign: The design could not be exported.']);
    expect(await files()).toEqual([]);
  });

  it('offers no page formats from a server without design.exportPages, naming its host', async () => {
    const w = setUp({ pagesServed: () => false });
    void w.bundles.exportDesign(remoteChat, DESIGN);
    expect(await w.shown()).toMatchObject({ pageFormats: { available: false, host: 'devbox' } });
    w.dismiss();
  });
});

describe('design export before the dialog', () => {
  it('refuses an old server, a design the chat cannot open, and one with no version to export', async () => {
    const old = setUp({ served: () => false });
    await old.bundles.exportDesign(remoteChat, DESIGN);
    const closed = setUp({ versions: vi.fn(async () => undefined) });
    await closed.bundles.exportDesign(chat, DESIGN);
    const none = setUp({ versions: vi.fn(async () => ({ ...LIST, versions: [LIST.versions[0]!] })) });
    await none.bundles.exportDesign(chat, DESIGN);
    expect(toasts).toEqual([
      `Could not export ${DESIGN}: Update the Damocles server on devbox to import and export designs.`,
      `Could not export ${DESIGN}: The chat cannot open this design.`,
      'Could not export Dashboard redesign: Finished before Damocles kept version files',
    ]);
  });

  it('offers the server update on an outdated server\'s toast, and its Update server runs it for the chat\'s host', async () => {
    const w = setUp({ served: () => false, notify: vi.fn(async (_severity, _message, actions) => actions?.[0]) });
    await w.bundles.exportDesign(remoteChat, DESIGN);
    expect(w.deps.notify).toHaveBeenCalledWith('error', `Could not export ${DESIGN}: Update the Damocles server on devbox to import and export designs.`, ['Update server']);
    await vi.waitFor(() => expect(w.deps.updateServer).toHaveBeenCalledWith(remoteChat.authority));
  });

  it('says the chat is not loaded only when core reports that, and a dialog that cannot be shown', async () => {
    const missing = setUp({ versions: vi.fn(async () => { throw new Error('The chat is not loaded'); }) });
    await missing.bundles.exportDesign(chat, DESIGN);
    const unbounded = setUp({ versions: vi.fn(async () => ({ ...LIST, title: 'x'.repeat(300) })) });
    await unbounded.bundles.exportDesign(chat, DESIGN);
    expect(toasts).toEqual([`Could not export ${DESIGN}: The chat is not loaded.`, 'The export dialog could not be shown. Try again.']);
  });
});

describe('the design export dialog\'s images', () => {
  const pagesZip = (names: readonly string[]): Promise<Uint8Array> => writeZip([
    { name: 'dashboard-redesign-v4/index.html', bytes: new TextEncoder().encode('<ul></ul>') },
    ...names.map((name) => ({ name: `dashboard-redesign-v4/screens/${name}.html`, bytes: new TextEncoder().encode(name) })),
  ]);

  it('builds the pages on the chat\'s core, renders each at each size in the design renderer, and saves the zip, following both in the dialog', async () => {
    const renderPng = vi.fn<DesignBundlesDeps['renderPng']>(async (_chat, html, width) => ({ png: new TextEncoder().encode(`${new TextDecoder().decode(html)}@${width}`), cut: false }));
    const w = setUp({ renderPng });
    held = await pagesZip(['S1-home', 'S2-cart']);
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    expect(await w.bundles.start({ requestId: request.requestId, format: 'png', version: 4, screens: [HOME, CART], includeStates: false, sizes: [390, 1280] })).toBe('started');
    await w.closed();
    const file = path.join(dir, 'dashboard-redesign-v4-png.zip');
    expect(w.deps.pickSavePath).toHaveBeenCalledWith('dashboard-redesign-v4-png.zip', { name: 'ZIP archive', extension: 'zip' });
    expect(renderPng.mock.calls.map(([target, , width]) => [target, width])).toEqual([[chat, 390], [chat, 1280], [chat, 390], [chat, 1280]]);
    expect(states.map(({ requestId: _id, ...state }) => state)).toEqual([
      { phase: 'building', file, built: 0, total: 2 },
      { phase: 'rendering', file, rendered: 0, total: 4, page: 'Home · Phone 390' },
      { phase: 'rendering', file, rendered: 1, total: 4, page: 'Home · Desktop 1280' },
      { phase: 'rendering', file, rendered: 2, total: 4, page: 'Cart · Phone 390' },
      { phase: 'rendering', file, rendered: 3, total: 4, page: 'Cart · Desktop 1280' },
      { phase: 'rendering', file, rendered: 4, total: 4 },
      { phase: 'saving', file },
    ]);
    expect(toasts).toEqual(['Exported Dashboard redesign v4 to dashboard-redesign-v4-png.zip']);
    expect(await files()).toEqual(['dashboard-redesign-v4-png.zip']);
  });

  it('saves one image as that PNG, named by its screen and width', async () => {
    const w = setUp({ renderPng: vi.fn(async () => ({ png: new TextEncoder().encode('PNG'), cut: false })) });
    held = await pagesZip(['S2-cart']);
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    await w.bundles.start({ requestId: request.requestId, format: 'png', version: 4, screens: [CART], includeStates: false, sizes: [1280] });
    await w.closed();
    expect(w.deps.pickSavePath).toHaveBeenCalledWith('dashboard-redesign-v4-S2-cart-1280.png', { name: 'PNG image', extension: 'png' });
  });

  it('names the pages cut at 16,384 px in the completion toast', async () => {
    const w = setUp({
      renderPng: vi.fn(async (_chat, html, width) => ({ png: new TextEncoder().encode('PNG'), cut: new TextDecoder().decode(html).startsWith('S2') && width === 390 })),
      language: () => 'en',
    });
    held = await pagesZip(['S1-home', 'S2-cart', 'S2-cart.empty', 'S2-cart.error']);
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    await w.bundles.start({ requestId: request.requestId, format: 'png', version: 4, screens: [HOME, CART], includeStates: true, sizes: [390, 1280] });
    await w.closed();
    await vi.waitFor(() => expect(toasts).toHaveLength(1));
    expect(toasts[0]).toBe('Exported Dashboard redesign v4 to dashboard-redesign-v4-png.zip. 3 pages were cut at 16,384 px: Cart (Phone 390), Cart (empty) (Phone 390), Cart (error) (Phone 390).');
  });

  it('names the cut pages in the toast as main shows a core\'s text, so a title cannot disguise itself', async () => {
    const w = setUp({
      versions: vi.fn(async () => ({ ...LIST, screens: [LIST.screens![0]!, { ...LIST.screens![1]!, title: 'Cart\u202egnp.exe' }] })),
      renderPng: vi.fn(async (_chat, html) => ({ png: new TextEncoder().encode('PNG'), cut: new TextDecoder().decode(html) === 'S2-cart' })),
    });
    held = await pagesZip(['S1-home', 'S2-cart']);
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    await w.bundles.start({ requestId: request.requestId, format: 'png', version: 4, screens: [HOME, CART], includeStates: false, sizes: [390] });
    await w.closed();
    await vi.waitFor(() => expect(toasts).toHaveLength(1));
    expect(toasts[0]).toBe('Exported Dashboard redesign v4 to dashboard-redesign-v4-png.zip. 1 page was cut at 16,384 px: Cart\\u{202E}gnp.exe (Phone 390).');
  });

  it('names the file, not the design, when the folder the Save dialog answered cannot be written', async () => {
    const w = setUp({ pickSavePath: vi.fn(async (name) => path.join(dir, 'gone', name)) });
    held = await pagesZip(['S1-home', 'S2-cart']);
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    await w.bundles.start({ requestId: request.requestId, format: 'png', version: 4, screens: [HOME, CART], includeStates: false, sizes: [1280] });
    await vi.waitFor(() => expect(states.at(-1)?.phase).toBe('failed'));
    expect(states.at(-1)).toMatchObject({ phase: 'failed', reason: 'The file could not be written.' });
    w.dismiss();
  });

  it('refuses a Save dialog answer in a session store, writing nothing there, and says why', async () => {
    const sessions = path.join(dir, '.damocles', 'pi', 'agent', 'sessions');
    await fs.mkdir(sessions, { recursive: true });
    const w = setUp({ pickSavePath: vi.fn(async (name) => path.join(sessions, name)) });
    held = await pagesZip(['S1-home', 'S2-cart']);
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    await w.bundles.start({ requestId: request.requestId, format: 'png', version: 4, screens: [HOME, CART], includeStates: false, sizes: [1280] });
    await vi.waitFor(() => expect(states.at(-1)?.phase).toBe('failed'));
    expect(states.at(-1)).toMatchObject({ phase: 'failed', reason: 'It is a Damocles chat file, which only the Damocles engine that owns it saves.' });
    expect(await fs.readdir(sessions)).toEqual([]);
    w.dismiss();
  });

  it('shows a size limit passed mid-export in the dialog, naming it, and writes nothing', async () => {
    const w = setUp({ renderPng: vi.fn(async () => { throw new RenderRefused('fullShotTooLarge'); }) });
    held = await pagesZip(['S1-home', 'S2-cart']);
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    await w.bundles.start({ requestId: request.requestId, format: 'png', version: 4, screens: [HOME, CART], includeStates: false, sizes: [1280] });
    await vi.waitFor(() => expect(states.at(-1)?.phase).toBe('failed'));
    expect(states.at(-1)).toMatchObject({ phase: 'failed', reason: 'An image is larger than 128 MB, the most one PNG of an export holds.' });
    expect(await files()).toEqual([]);
    w.dismiss();
  });

  it('ends the render in hand on Cancel, closes the dialog, and leaves no file', async () => {
    let signal: AbortSignal | undefined;
    const w = setUp({ renderPng: vi.fn<DesignBundlesDeps['renderPng']>((_chat, _html, _width, aborted) => new Promise((_resolve, reject) => {
      signal = aborted;
      aborted.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    })) });
    held = await pagesZip(['S1-home', 'S2-cart']);
    const exported = w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    await w.bundles.start({ requestId: request.requestId, format: 'png', version: 4, screens: [HOME, CART], includeStates: false, sizes: [1280] });
    await vi.waitFor(() => expect(signal).toBeDefined());
    w.bundles.cancel(request.requestId);
    await w.closed();
    await exported;
    expect(signal!.aborted).toBe(true);
    // the temp file the zip streamed into goes once the render's abort reaches the write
    await vi.waitFor(async () => expect(await files()).toEqual([]));
    expect(toasts).toEqual([]);
  });
});

describe('the design export dialog\'s PDF', () => {
  const pagesZip = (names: readonly string[]): Promise<Uint8Array> => writeZip([
    { name: 'dashboard-redesign-v4/index.html', bytes: new TextEncoder().encode('<ul></ul>') },
    ...names.map((name) => ({ name: `dashboard-redesign-v4/screens/${name}.html`, bytes: new TextEncoder().encode(name) })),
  ]);

  /**
   * A merge that records its pages and metadata and saves `%PDF-` and the pages' bytes; `refuse` makes its save pass the bound,
   * `fail` makes it throw.
   */
  function merging(options: { readonly refuse?: boolean; readonly fail?: boolean } = {}) {
    const added: [string, string][] = [];
    const metas: PdfMeta[] = [];
    let closed = 0;
    const mergePdf = (signal: AbortSignal): PdfMerge => ({
      add: async (pdf, bookmark) => {
        signal.throwIfAborted();
        added.push([new TextDecoder().decode(pdf), bookmark]);
      },
      save: async function* (meta) {
        metas.push(meta);
        if (options.refuse) throw new PdfMergeLimit();
        if (options.fail) throw new Error('The PDF merge failed: pdf-lib threw');
        yield new TextEncoder().encode(`%PDF-${added.map(([pdf]) => pdf).join('|')}`);
      },
      close: () => {
        closed++;
      },
    });
    return { mergePdf, added, metas, closed: () => closed };
  }

  // resolves with the dialog's states once main pushed a failed one
  function failedState(): { readonly pushState: DesignBundlesDeps['pushState']; readonly failed: Promise<DesignExportState> } {
    let markFailed!: (state: DesignExportState) => void;
    const failed = new Promise<DesignExportState>((resolve) => { markFailed = resolve; });
    return {
      pushState: (state) => {
        states.push(state);
        if (state.phase === 'failed') markFailed(state);
      },
      failed,
    };
  }

  it('prints each page at each size, merges them with a bookmark each naming the page, state and size, titles the document and saves one .pdf', async () => {
    const merge = merging();
    const renderPdf = vi.fn<DesignBundlesDeps['renderPdf']>(async (_chat, html, width) => ({ pdf: new TextEncoder().encode(`${new TextDecoder().decode(html)}@${width}`), cssHeight: 900, cut: false }));
    const w = setUp({ renderPdf, mergePdf: merge.mergePdf, language: () => 'el' });
    held = await pagesZip(['S1-home', 'S2-cart', 'S2-cart.empty', 'S2-cart.error']);
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    expect(await w.bundles.start({ requestId: request.requestId, format: 'pdf', version: 4, screens: [HOME, CART], includeStates: true, sizes: [390, 1280] })).toBe('started');
    await w.closed();
    const file = path.join(dir, 'dashboard-redesign-v4.pdf');
    expect(w.deps.pickSavePath).toHaveBeenCalledWith('dashboard-redesign-v4.pdf', { name: 'PDF document', extension: 'pdf' });
    expect(renderPdf.mock.calls.map(([target, , width]) => [target, width])).toEqual(Array.from({ length: 4 }, () => [[chat, 390], [chat, 1280]]).flat());
    expect(merge.added.map(([, bookmark]) => bookmark)).toEqual([
      'Home · Phone 390', 'Home · Desktop 1280', 'Cart · Phone 390', 'Cart · Desktop 1280',
      'Cart (empty) · Phone 390', 'Cart (empty) · Desktop 1280', 'Cart (error) · Phone 390', 'Cart (error) · Desktop 1280',
    ]);
    expect(merge.metas).toEqual([{ title: 'Dashboard redesign v4', language: 'el', date: expect.any(Number) }]);
    expect(merge.closed()).toBe(1);
    expect(states.map(({ requestId: _id, ...state }) => state)).toEqual([
      { phase: 'building', file, built: 0, total: 4 },
      ...merge.added.map(([, bookmark], rendered) => ({ phase: 'rendering', file, rendered, total: 8, page: bookmark })),
      { phase: 'rendering', file, rendered: 8, total: 8 },
      { phase: 'saving', file },
    ]);
    expect((await fs.readFile(file, 'utf8')).startsWith('%PDF-S1-home@390|')).toBe(true);
    expect(toasts).toEqual(['Exported Dashboard redesign v4 to dashboard-redesign-v4.pdf']);
    expect(await files()).toEqual(['dashboard-redesign-v4.pdf']);
  });

  it('names one page of one screen at one size still as the design\'s .pdf', async () => {
    const merge = merging();
    const w = setUp({ mergePdf: merge.mergePdf });
    held = await pagesZip(['S1-home']);
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    await w.bundles.start({ requestId: request.requestId, format: 'pdf', version: 4, screens: [HOME], includeStates: false, sizes: [1280] });
    await w.closed();
    expect(w.deps.pickSavePath).toHaveBeenCalledWith('dashboard-redesign-v4.pdf', { name: 'PDF document', extension: 'pdf' });
    expect(merge.added.map(([, bookmark]) => bookmark)).toEqual(['Home · Desktop 1280']);
  });

  it('names the pages cut at 16,384 px in the completion toast', async () => {
    const merge = merging();
    let markToast!: () => void;
    const toasted = new Promise<void>((resolve) => { markToast = resolve; });
    const w = setUp({
      mergePdf: merge.mergePdf,
      renderPdf: vi.fn(async (_chat, html, width) => ({ pdf: new TextEncoder().encode('%PDF-'), cssHeight: 900, cut: new TextDecoder().decode(html) === 'S2-cart' && width === 1280 })),
      notify: async (_severity, message) => {
        toasts.push(message);
        markToast();
        return undefined;
      },
    });
    held = await pagesZip(['S1-home', 'S2-cart']);
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    await w.bundles.start({ requestId: request.requestId, format: 'pdf', version: 4, screens: [HOME, CART], includeStates: false, sizes: [390, 1280] });
    await toasted;
    expect(toasts).toEqual(['Exported Dashboard redesign v4 to dashboard-redesign-v4.pdf. 1 page was cut at 16,384 px: Cart (Desktop 1280).']);
  });

  it('shows the page limit in the dialog when a page prints past 64 MB, and writes nothing', async () => {
    const merge = merging();
    const { pushState, failed } = failedState();
    const w = setUp({ mergePdf: merge.mergePdf, pushState, renderPdf: vi.fn(async () => { throw new RenderRefused('pdfTooLarge'); }) });
    held = await pagesZip(['S1-home']);
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    await w.bundles.start({ requestId: request.requestId, format: 'pdf', version: 4, screens: [HOME], includeStates: false, sizes: [1280] });
    expect(await failed).toMatchObject({ phase: 'failed', reason: 'A page is larger than 64 MB, the most one page of a PDF export holds.' });
    expect(merge.closed()).toBe(1);
    expect(await files()).toEqual([]);
    w.dismiss();
  });

  it('names the design, not the file, when the merge fails while the dialog shows the save', async () => {
    const merge = merging({ fail: true });
    const { pushState, failed } = failedState();
    const w = setUp({ mergePdf: merge.mergePdf, pushState });
    held = await pagesZip(['S1-home']);
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    await w.bundles.start({ requestId: request.requestId, format: 'pdf', version: 4, screens: [HOME], includeStates: false, sizes: [1280] });
    expect(await failed).toMatchObject({ phase: 'failed', reason: 'The design could not be exported.' });
    expect(states.at(-2)?.phase).toBe('saving');
    expect(await files()).toEqual([]);
    w.dismiss();
  });

  it('shows the merged limit in the dialog when the PDF passes 256 MB, and leaves no temp file', async () => {
    const merge = merging({ refuse: true });
    const { pushState, failed } = failedState();
    const w = setUp({ mergePdf: merge.mergePdf, pushState });
    held = await pagesZip(['S1-home']);
    void w.bundles.exportDesign(chat, DESIGN);
    const request = await w.shown();
    await w.bundles.start({ requestId: request.requestId, format: 'pdf', version: 4, screens: [HOME], includeStates: false, sizes: [1280] });
    expect(await failed).toMatchObject({ phase: 'failed', reason: 'The pages would make a PDF larger than 256 MB, the most a PDF export holds.' });
    expect(merge.closed()).toBe(1);
    expect(await files()).toEqual([]);
    w.dismiss();
  });
});
