import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactBundleSummary } from '../../../shared/types/bundles';
import { ArtifactBundles, shownChatTitle, type ArtifactBundlesDeps, type BundleChat } from '../artifacts/artifact-bundles';
import { ArtifactTransfer } from '../artifacts/artifact-transfer';

const ARTIFACT = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.release-dashboard';
const TRANSFER = '0123456789abcdef0123456789abcdef';
const IMPORT = 'fedcba9876543210fedcba9876543210';
const chat: BundleChat = { panelId: 'chat-1', authority: 'local' };
const remoteChat: BundleChat = { panelId: 'chat-2', authority: 'ssh:devbox' };
const LOOK = { kind: 'dark' as const, palette: { '--d-bg': '#000' } };
const SUMMARY: ArtifactBundleSummary = { kind: 'artifact', title: 'Release dashboard', versions: 3, size: 4, exportedAt: 1, appVersion: '3.7.0', includesState: false, tools: [], chatId: 'c', name: 'release-dashboard-0a1b2c3d', folder: '/home/u/.damocles/artifacts/c/release-dashboard-0a1b2c3d' };

let dir: string;
let toasts: string[];
let ended: string[];
let cancelled: string[];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'damocles-bundles-'));
  toasts = [];
  ended = [];
  cancelled = [];
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const t = (message: string, ...args: Array<string | number>): string => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));

function setUp(overrides: Partial<ArtifactBundlesDeps> = {}): { bundles: ArtifactBundles; deps: ArtifactBundlesDeps } {
  const page = new TextEncoder().encode('PK bundle');
  const deps: ArtifactBundlesDeps = {
    transfer: new ArtifactTransfer({ platform: process.platform, log: () => undefined }),
    bundlesServed: () => true,
    designBundlesServed: () => true,
    info: vi.fn(async () => ({ title: 'Release dashboard', path: '/x/index.html' })),
    exportStart: vi.fn(async () => ({ transferId: TRANSFER, size: page.byteLength, fileName: 'release-dashboard.damocles-artifact' })),
    exportWire: () => ({ chunk: async () => ({ bytes: page }), end: async (id) => void ended.push(id) }),
    importWire: () => ({
      importStart: async () => ({ importId: IMPORT }),
      importChunk: async () => true,
      importCancel: async (id) => void cancelled.push(id),
    }),
    importPrepare: vi.fn(async () => SUMMARY),
    importCommit: vi.fn(async () => ({ artifactId: `c.${SUMMARY.name}`, title: 'Release dashboard' })),
    look: () => LOOK,
    renderPdf: vi.fn(async () => new TextEncoder().encode('%PDF-1.7')),
    renderPng: vi.fn(async () => ({ png: new Uint8Array([0x89]), cssWidth: 1280, cssHeight: 16_384, contentHeight: 20_000, leftOut: 3616 })),
    chatTitle: async () => 'Release planning',
    askExport: vi.fn(async () => ({ format: 'bundle' as const, includeState: true })),
    pickSavePath: vi.fn(async (_format, name) => path.join(dir, name)),
    pickBundle: vi.fn(async () => undefined),
    askImport: vi.fn(async () => 'import' as const),
    pickChat: vi.fn(async () => chat),
    openTab: vi.fn(),
    notify: vi.fn(async (_severity, message) => {
      toasts.push(message);
      return undefined;
    }),
    hostName: (authority) => (authority === 'local' ? undefined : 'devbox'),
    updateServer: vi.fn(async () => undefined),
    t,
    language: () => 'en',
    render: (text) => text.message,
    log: () => undefined,
    ...overrides,
  };
  return { bundles: new ArtifactBundles(deps), deps };
}

describe('export', () => {
  it('writes nothing and starts no export or render until the Save dialog is answered', async () => {
    for (const cancelAt of ['dialog', 'save'] as const) {
      const { bundles, deps } = setUp({
        askExport: vi.fn(async () => (cancelAt === 'dialog' ? undefined : { format: 'pdf' as const, includeState: false })),
        pickSavePath: vi.fn(async () => undefined),
      });
      await bundles.exportArtifact(chat, ARTIFACT, {});
      expect(deps.exportStart).not.toHaveBeenCalled();
      expect(deps.renderPdf).not.toHaveBeenCalled();
      expect(deps.pickSavePath).toHaveBeenCalledTimes(cancelAt === 'dialog' ? 0 : 1);
    }
    expect(await fs.readdir(dir)).toEqual([]);
    expect(toasts).toEqual([]);
  });

  it('asks with the title and what the tab knows, proposes the artifact name, and saves the bundle with its saved state as chosen', async () => {
    const { bundles, deps } = setUp();
    await bundles.exportArtifact(chat, ARTIFACT, { version: 12, stateBytes: 40 });
    expect(deps.askExport).toHaveBeenCalledWith({ title: 'Release dashboard', version: 12, stateBytes: 40 });
    expect(deps.pickSavePath).toHaveBeenCalledWith('bundle', 'release-dashboard.damocles-artifact');
    expect(deps.exportStart).toHaveBeenCalledWith(chat, ARTIFACT, 'bundle', true, undefined);
    expect(await fs.readFile(path.join(dir, 'release-dashboard.damocles-artifact'), 'utf8')).toBe('PK bundle');
    expect(ended).toEqual([TRANSFER]);
    expect(toasts).toEqual(['Exported Release dashboard to release-dashboard.damocles-artifact.']);
  });

  it('cuts a long title between pieces in the dialog and in the import toast, never inside an escape', async () => {
    const escapes = `a${'\u0007'.repeat(200)}`;
    const { bundles, deps } = setUp({ info: vi.fn(async () => ({ title: escapes, path: '/x/index.html' })), pickSavePath: vi.fn(async () => undefined) });
    await bundles.exportArtifact(chat, ARTIFACT, {});
    expect(deps.askExport).toHaveBeenCalledWith({ title: `a${'\\u{7}'.repeat(23)}` });
    const file = path.join(dir, 'release.damocles-artifact');
    await fs.writeFile(file, 'PK');
    const imported = setUp({ importCommit: vi.fn(async () => ({ artifactId: `c.${SUMMARY.name}`, title: escapes })) });
    await imported.bundles.importFile(chat, file);
    expect(toasts).toEqual([`Imported a${'\\u{7}'.repeat(23)} into Release planning.`]);
  });

  it('exports the standalone page with the window\'s look and its saved state as chosen', async () => {
    for (const includeState of [true, false]) {
      const { bundles, deps } = setUp({ askExport: vi.fn(async () => ({ format: 'html' as const, includeState })) });
      await bundles.exportArtifact(chat, ARTIFACT, { stateBytes: 40 });
      expect(deps.askExport).toHaveBeenCalledWith({ title: 'Release dashboard', stateBytes: 40 });
      expect(deps.pickSavePath).toHaveBeenCalledWith('html', 'release-dashboard.html');
      expect(deps.exportStart).toHaveBeenCalledWith(chat, ARTIFACT, 'html', includeState, LOOK);
    }
  });

  it('ends the export and toasts the cause when a chunk fails, leaving no file', async () => {
    const { bundles } = setUp({ exportWire: () => ({ chunk: async () => undefined, end: async (id) => void ended.push(id) }) });
    await bundles.exportArtifact(chat, ARTIFACT, {});
    expect(ended).toEqual([TRANSFER]);
    expect(await fs.readdir(dir)).toEqual([]);
    expect(toasts).toEqual(['Could not export Release dashboard: The file could not be written.']);
  });

  it('refuses a Save dialog answer in a session store, writing nothing there, and says why', async () => {
    const sessions = path.join(dir, '.damocles', 'pi', 'agent', 'sessions');
    await fs.mkdir(sessions, { recursive: true });
    for (const format of ['bundle', 'pdf'] as const) {
      const { bundles } = setUp({ askExport: vi.fn(async () => ({ format, includeState: false })), pickSavePath: vi.fn(async (_format, name) => path.join(sessions, name)) });
      await bundles.exportArtifact(chat, ARTIFACT, {});
    }
    expect(await fs.readdir(sessions)).toEqual([]);
    expect(toasts).toEqual(Array(2).fill('Could not export Release dashboard: It is a Damocles chat file, which only the Damocles engine that owns it saves.'));
  });

  it('shows core\'s refusal, and refuses a bundle or page on a server without the bundle features before the Save dialog', async () => {
    const refused = setUp({ exportStart: vi.fn(async () => ({ refused: { message: 'The artifact is larger than 64 MiB.' } })) });
    await refused.bundles.exportArtifact(chat, ARTIFACT, {});
    const old = setUp({ bundlesServed: () => false });
    await old.bundles.exportArtifact(remoteChat, ARTIFACT, {});
    expect(old.deps.pickSavePath).not.toHaveBeenCalled();
    expect(toasts).toEqual(['Could not export Release dashboard: The artifact is larger than 64 MiB.', 'Could not export Release dashboard: Update the Damocles server on devbox to import and export artifacts.']);
  });

  it('offers the server update on an outdated server\'s toast, and its Update server runs it for the chat\'s host', async () => {
    const { bundles, deps } = setUp({ bundlesServed: () => false, notify: vi.fn(async (_severity, message, actions) => {
      toasts.push(message);
      return actions?.[0];
    }) });
    await bundles.exportArtifact(remoteChat, ARTIFACT, {});
    expect(deps.notify).toHaveBeenCalledWith('error', 'Could not export Release dashboard: Update the Damocles server on devbox to import and export artifacts.', ['Update server']);
    await vi.waitFor(() => expect(deps.updateServer).toHaveBeenCalledWith(remoteChat.authority));
  });

  it('says Open in browser needs the server update, offering it, and passes a server that serves bundles', async () => {
    const served = setUp();
    expect(served.bundles.servesBundles(remoteChat, (reason) => `Could not open Release dashboard in the browser: ${reason}`)).toBe(true);
    expect(served.deps.notify).not.toHaveBeenCalled();
    const old = setUp({ bundlesServed: () => false });
    expect(old.bundles.servesBundles(remoteChat, (reason) => `Could not open Release dashboard in the browser: ${reason}`)).toBe(false);
    expect(old.deps.notify).toHaveBeenCalledWith('error', 'Could not open Release dashboard in the browser: Update the Damocles server on devbox to import and export artifacts.', ['Update server']);
  });

  it('says the bundle could not be built when core\'s export start fails, not that the chat is not loaded', async () => {
    const { bundles } = setUp({ exportStart: vi.fn(async () => {
      throw new Error('object 3f2a… is missing');
    }) });
    await bundles.exportArtifact(chat, ARTIFACT, {});
    expect(toasts).toEqual(['Could not export Release dashboard: The bundle could not be built.']);
  });

  it('renders a PDF or a PNG after the Save answer, and names the height a PNG leaves out', async () => {
    const pdf = setUp({ askExport: vi.fn(async () => ({ format: 'pdf' as const, includeState: false })), bundlesServed: () => false });
    await pdf.bundles.exportArtifact(chat, ARTIFACT, {});
    expect(await fs.readFile(path.join(dir, 'release-dashboard.pdf'), 'utf8')).toBe('%PDF-1.7');
    const png = setUp({ askExport: vi.fn(async () => ({ format: 'png' as const, includeState: false })) });
    await png.bundles.exportArtifact(chat, ARTIFACT, {});
    expect(png.deps.renderPdf).not.toHaveBeenCalled();
    expect(toasts).toEqual(['Exported Release dashboard to release-dashboard.pdf.', 'Exported Release dashboard to release-dashboard.png. The image stops at 16,384 px; the 3,616 px below it are left out.']);
  });

  it('saves a 6,000 px page as one uncut PNG and names no height left out', async () => {
    const tall = setUp({ askExport: vi.fn(async () => ({ format: 'png' as const, includeState: false })), renderPng: vi.fn(async () => ({ png: new Uint8Array([0x89, 0x50]), cssWidth: 1280, cssHeight: 6000, contentHeight: 6000, leftOut: 0 })) });
    await tall.bundles.exportArtifact(chat, ARTIFACT, {});
    expect(new Uint8Array(await fs.readFile(path.join(dir, 'release-dashboard.png')))).toEqual(new Uint8Array([0x89, 0x50]));
    expect(toasts).toEqual(['Exported Release dashboard to release-dashboard.png.']);
  });
});

describe('import', () => {
  async function bundleFile(name = 'release.damocles-artifact'): Promise<string> {
    const file = path.join(dir, name);
    await fs.writeFile(file, 'PK');
    return file;
  }

  it('uploads, shows the summary for the chat, commits, and the toast\'s Open opens the tab', async () => {
    const file = await bundleFile();
    const { bundles, deps } = setUp({ notify: vi.fn(async (_severity, message) => {
      toasts.push(message);
      return 'Open';
    }) });
    await bundles.importFile(chat, file);
    expect(deps.importPrepare).toHaveBeenCalledWith(chat, IMPORT, 'release.damocles-artifact', 'artifact');
    expect(deps.askImport).toHaveBeenCalledWith(SUMMARY, 'Release planning', file);
    expect(deps.importCommit).toHaveBeenCalledWith(chat, IMPORT, 'artifact');
    expect(toasts).toEqual(['Imported Release dashboard into Release planning.']);
    await vi.waitFor(() => expect(deps.openTab).toHaveBeenCalledWith(chat, `c.${SUMMARY.name}`));
    expect(cancelled).toEqual([]);
  });

  it("names the chat as the sidebar does, the title read for it, in the summary and the toast; an untitled chat is New chat", async () => {
    const file = await bundleFile();
    const renamed = setUp({ chatTitle: vi.fn(async () => 'Release planning') });
    await renamed.bundles.importFile(chat, file);
    expect(renamed.deps.askImport).toHaveBeenCalledWith(SUMMARY, 'Release planning', file);
    expect(toasts).toEqual(['Imported Release dashboard into Release planning.']);
    expect(shownChatTitle('Release planning', t)).toBe('Release planning');
    expect(shownChatTitle('', t)).toBe('New chat');
  });

  it('cancels on Cancel, and on Choose another file cancels and imports the next file the Open dialog gives', async () => {
    const first = await bundleFile('bad.damocles-artifact');
    const second = await bundleFile('good.damocles-artifact');
    const answers = ['chooseAnother', 'cancel'] as const;
    const { bundles, deps } = setUp({ askImport: vi.fn(async () => answers[(deps.askImport as ReturnType<typeof vi.fn>).mock.calls.length - 1]!), pickBundle: vi.fn(async () => second) });
    await bundles.importFile(chat, first);
    expect((deps.importPrepare as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[2])).toEqual(['bad.damocles-artifact', 'good.damocles-artifact']);
    expect(cancelled).toEqual([IMPORT, IMPORT]);
    expect(deps.importCommit).not.toHaveBeenCalled();
  });

  it('reads no file the path rule refuses and says why; a file the OS opened that fails it is ignored without asking', async () => {
    const { bundles, deps } = setUp();
    await fs.writeFile(path.join(dir, 'notes.txt'), 'x');
    await bundles.importFile(chat, path.join(dir, 'notes.txt'));
    await bundles.importFile(chat, 'relative.damocles-artifact');
    await bundles.importOpened('--user-data-dir=/tmp/x.damocles-artifact');
    await bundles.importOpened(path.join(dir, 'missing.damocles-artifact'));
    expect(deps.pickChat).not.toHaveBeenCalled();
    expect(deps.importPrepare).not.toHaveBeenCalled();
    expect(toasts).toEqual(['Could not import notes.txt: It is not a Damocles bundle on this computer.', 'Could not import relative.damocles-artifact: It is not a Damocles bundle on this computer.']);
  });

  it('imports a design bundle, dropped or opened, into the chat and names the design chat it made under it', async () => {
    const file = await bundleFile('dashboard-v4.damocles-design');
    const design = { ...SUMMARY, kind: 'design' as const, version: 4, versions: [{ version: 4, finishedAt: 1 }], decisions: 11, screens: 6, includesReferences: false, name: 'dashboard-redesign-i0a1b2c3d' };
    const { tools: _tools, includesState: _state, ...summary } = design;
    const { bundles, deps } = setUp({ importPrepare: vi.fn(async () => summary), importCommit: vi.fn(async () => ({ designId: 'c.dashboard-redesign-i0a1b2c3d', title: 'Dashboard redesign' })) });
    await bundles.importFile(chat, file);
    expect(deps.importPrepare).toHaveBeenCalledWith(chat, IMPORT, 'dashboard-v4.damocles-design', 'design');
    expect(deps.importCommit).toHaveBeenCalledWith(chat, IMPORT, 'design');
    expect(toasts).toEqual(['Created the design chat Dashboard redesign under Release planning.']);
    expect(deps.openTab).not.toHaveBeenCalled();
    const picked = setUp({ importPrepare: vi.fn(async () => summary), importCommit: vi.fn(async () => ({ designId: 'c.x-i0a1b2c3d', title: 'X' })) });
    await picked.bundles.importOpened(file);
    expect(picked.deps.pickChat).toHaveBeenCalledWith('dashboard-v4.damocles-design');
    expect(picked.deps.importCommit).toHaveBeenCalledWith(chat, IMPORT, 'design');
  });

  it('says to update a server that serves artifact bundles and not design bundles, reading nothing', async () => {
    const file = await bundleFile('dashboard-v4.damocles-design');
    const { bundles, deps } = setUp({ designBundlesServed: () => false });
    await bundles.importFile(remoteChat, file);
    expect(deps.importPrepare).not.toHaveBeenCalled();
    expect(deps.notify).toHaveBeenCalledWith('error', 'Could not import dashboard-v4.damocles-design: Update the Damocles server on devbox to import and export designs.', ['Update server']);
  });

  it('says to copy a bundle the Open dialog picked on a Windows share to a drive first', async () => {
    const { bundles, deps } = setUp({ transfer: new ArtifactTransfer({ platform: 'win32', log: () => undefined }) });
    await bundles.importFile(chat, '\\\\server\\share\\release.damocles-artifact');
    expect(deps.importPrepare).not.toHaveBeenCalled();
    expect(toasts).toEqual(['Could not import release.damocles-artifact: Damocles opens bundles only from a drive of this computer. Copy the file there first.']);
  });

  it('asks which chat a file the OS opened goes into, and imports nothing when none is picked', async () => {
    const file = await bundleFile();
    const none = setUp({ pickChat: vi.fn(async () => undefined) });
    await none.bundles.importOpened(file);
    expect(none.deps.pickChat).toHaveBeenCalledWith('release.damocles-artifact');
    expect(none.deps.importPrepare).not.toHaveBeenCalled();
    const picked = setUp();
    await picked.bundles.importOpened(file);
    expect(picked.deps.importCommit).toHaveBeenCalledWith(chat, IMPORT, 'artifact');
  });

  it('cancels the import when a step after the upload fails, and shows core\'s refusals as they are', async () => {
    const file = await bundleFile();
    const logged: string[] = [];
    const failing = setUp({ importPrepare: vi.fn(async () => {
      throw new Error('The host chat is not loaded\n[bundles] forged');
    }), log: (line) => logged.push(line) });
    await failing.bundles.importFile(chat, file);
    expect(cancelled).toEqual([IMPORT]);
    // the path and the error quoted, so neither can start a log line
    expect(logged).toEqual([`[bundles] importing ${JSON.stringify(file)} failed in its chat step: "The host chat is not loaded\\n[bundles] forged"`]);
    const refused = setUp({ importWire: () => ({ importStart: async () => ({ refused: { message: 'The bundle is larger than 100 MiB.' } }), importChunk: async () => true, importCancel: async () => undefined }) });
    await refused.bundles.importFile(chat, file);
    expect(toasts).toEqual(['Could not import release.damocles-artifact: The chat is not loaded.', 'Could not import release.damocles-artifact: The bundle is larger than 100 MiB.']);
  });
});
