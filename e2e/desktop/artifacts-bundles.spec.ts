import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { strToU8, unzipSync, zipSync } from 'fflate';
import { mainLog, type DesktopApp, type LaunchOptions } from './support/app';
import { readManifest, versionsOnDisk } from './support/artifact-versions';
import { artifactTabs, chatWithSession, inArtifactView, paneWidth, send, tabStatus } from './support/artifacts';
import { focusedPage } from './support/browser';
import { recordOpenExternal } from './support/design';
import { expectModulesRan, MODULE_FILES, moduleScript, openFileWindow } from './support/exported-pages';
import { quickPick } from './support/editor';
import { chatById, expect, nextChat, test } from './support/fixtures';
import { seedStubModel, type HermeticHome } from './support/hermetic';
import { call, startOpenAIStub, type OpenAIStub, type StubReply } from './support/openai-stub';
import { readyOverlay } from './support/overlay';
import { setPageSize } from './support/screenshots';
import { setContentSize } from './support/settings';
import { popupPage, popupToasts, pressKeys, PRIMARY, shellPage, shellState } from './support/shell';
import { answerSaveDialog, awaitCheckedTurnEnd, chatInput } from './support/ui';

// Artifact export and import: the tab's Export dialog and Open in browser, and a bundle reaching the import summary from the
// gallery's Import, a drop on the chat, and a file the OS opened. The system Save and Open dialogs are stubbed in main.

test.describe.configure({ timeout: 300_000 });

const TITLE = 'Release dashboard';
const NAME = 'release-dashboard';
const SOURCE = 'Flaky test triage';
const TARGET = 'Release planning';
// The pane widths each journey runs at: the design's base breakpoint and its xl layout.
const WIDTHS = [390, 1280] as const;
const BUNDLE_FILE = `${NAME}.damocles-artifact`;

// The page saves a value as it loads; its asset script marks the body and tries the network, which every export keeps off.
const PAGE = (heading: string): string => [
  '<!doctype html>',
  '<html lang="en">',
  `<head><meta charset="utf-8"><title>${TITLE}</title><script src="assets/app.js"></script></head>`,
  `<body><h1 id="heading">${heading}</h1>`,
  // the key is built at run time, so a served page that holds it holds saved state
  '<script>window.damocles?.state.set(["saved", "marker"].join("-"), 42);</script>',
  '</body></html>',
  '',
].join('\n');
const ASSET = [
  'addEventListener("DOMContentLoaded", () => {',
  '  document.body.dataset.asset = "ran";',
  '  fetch("http://127.0.0.1:9/probe").then(() => { document.body.dataset.net = "reached"; }, () => { document.body.dataset.net = "blocked"; });',
  '});',
  '',
].join('\n');

type Launch = (options?: LaunchOptions) => Promise<DesktopApp>;

interface Setup {
  readonly app: ElectronApplication;
  readonly shell: Page;
  readonly source: Page;
  readonly target: Page;
  readonly sourceId: string;
  readonly targetId: string;
  readonly artifacts: string;
  readonly dir: string;
}

async function runTurn(tab: Page, stub: OpenAIStub, prompt: string, replies: readonly StubReply[], done: string): Promise<void> {
  stub.replies.push(...replies);
  await send(tab, prompt);
  await expect(tab.getByText(done, { exact: true })).toBeVisible({ timeout: 60_000 });
  await awaitCheckedTurnEnd(tab);
}

/**
 * The source chat writes the dashboard in two runs (v1, v2), whose tab opens at the first write and saves its state; then a
 * second chat of the same project, the one bundles are imported into.
 */
async function setup(home: HermeticHome, launch: Launch, stub: OpenAIStub): Promise<Setup> {
  seedStubModel(home, stub.baseUrl);
  const { app } = await launch();
  const { tab: source, folder } = await chatWithSession(app, home);
  const shell = await shellPage(app);
  const sourceId = path.basename(folder);
  expect(await shell.evaluate(([id, title]) => window.damoclesShell!.renameChat(id, title), [sourceId, SOURCE] as const)).toEqual({ ok: true });
  const artifact = path.join(folder, NAME);
  await runTurn(source, stub, 'Show the dashboard', [
    call('write', { path: path.join(artifact, 'assets', 'app.js'), content: ASSET }),
    call('write', { path: path.join(artifact, 'index.html'), content: PAGE('v1') }),
    { chunks: ['Made the dashboard.'] },
  ], 'Made the dashboard.');
  await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
  await runTurn(source, stub, 'Rename the heading', [call('write', { path: path.join(artifact, 'index.html'), content: PAGE('v2') }), { chunks: ['Renamed it.'] }], 'Renamed it.');
  await expect.poll(() => versionsOnDisk(artifact), { timeout: 30_000 }).toEqual([1, 2]);
  await expect.poll(() => inArtifactView<string>(app, 'document.getElementById("heading")?.textContent ?? ""')).toBe('v2');
  await expect.poll(() => fs.existsSync(path.join(artifact, 'state.json')), { timeout: 30_000 }).toBe(true);

  const projectKey = (await shellState(app)).selected.projectKey!;
  const opened = nextChat(app, [source]);
  await shell.evaluate((key) => window.damoclesShell!.newChat(key), projectKey);
  const target = await opened;
  await send(target, 'Start planning');
  let targetId: string | undefined;
  await expect.poll(async () => {
    targetId = (await shellState(app)).selected.chatId;
    return targetId !== undefined && !targetId.startsWith('new:') && targetId !== sourceId;
  }, { timeout: 60_000 }).toBe(true);
  await awaitCheckedTurnEnd(target);
  expect(await shell.evaluate(([id, title]) => window.damoclesShell!.renameChat(id, title), [targetId!, TARGET] as const)).toEqual({ ok: true });
  return { app, shell, source, target, sourceId, targetId: targetId!, artifacts: path.dirname(folder), dir: home.project };
}

interface StandaloneRun {
  readonly requests: readonly string[];
  readonly marks: Readonly<Record<'asset' | 'net' | 'heading', string | undefined>>;
  readonly read: unknown;
}

/**
 * Loads `page` (a file path or an http URL) in a hidden window of its own session and waits until its asset set both marks;
 * returns the marks, the heading, what the expression `read` resolves to in the page then, and every request but a data: URL.
 */
async function standaloneRun(app: ElectronApplication, partition: string, page: string, read?: string): Promise<StandaloneRun> {
  type Requests = { __e2eStandaloneRequests?: Map<number, string[]> };
  const windowId = await app.evaluate(async ({ BrowserWindow, session }, [part, target]) => {
    const requests: string[] = [];
    const own = session.fromPartition(part);
    own.webRequest.onBeforeRequest((details, callback) => {
      if (!details.url.startsWith('data:')) requests.push(details.url);
      callback({});
    });
    const win = new BrowserWindow({ show: false, webPreferences: { session: own } });
    ((globalThis as Requests).__e2eStandaloneRequests ??= new Map()).set(win.id, requests);
    await (/^https?:/.test(target) ? win.loadURL(target) : win.loadFile(target));
    return win.id;
  }, [partition, page] as const);
  let marks: StandaloneRun['marks'] = { asset: undefined, net: undefined, heading: undefined };
  await expect.poll(async () => {
    marks = await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)!.webContents.executeJavaScript('({ asset: document.body.dataset.asset, net: document.body.dataset.net, heading: document.getElementById("heading")?.textContent })'), windowId);
    return marks.asset !== undefined && marks.net !== undefined;
  }, { message: 'the standalone page set its asset and network marks' }).toBe(true);
  const value = read === undefined ? undefined : await app.evaluate(({ BrowserWindow }, [id, code]) => BrowserWindow.fromId(id)!.webContents.executeJavaScript(code) as Promise<unknown>, [windowId, read] as const);
  const requests = await app.evaluate(({ BrowserWindow }, id) => {
    BrowserWindow.fromId(id)!.destroy();
    const all = (globalThis as Requests).__e2eStandaloneRequests!;
    const seen = all.get(id)!;
    all.delete(id);
    return seen;
  }, windowId);
  return { requests, marks, read: value };
}

type SystemFileDrag = (type: 'dragEnter' | 'dragOver' | 'drop') => Promise<void>;

/**
 * Drags `file` from outside the app over the middle of `page` through CDP, as the OS hands Chromium a file drag: the page's
 * DataTransfer holds a disk-backed File whose path webUtils.getPathForFile reads.
 */
async function systemFileDrag(app: ElectronApplication, page: Page, file: string, run: (drag: SystemFileDrag) => Promise<void>): Promise<void> {
  const [x, y] = await page.evaluate(() => [innerWidth / 2, innerHeight / 2] as const);
  const cdp = await app.context().newCDPSession(page);
  try {
    // dragOperationsMask 1: copy, the effect the chat's drop target asks for
    await run(async (type) => {
      await cdp.send('Input.dispatchDragEvent', { type, x, y, data: { items: [], files: [file], dragOperationsMask: 1 } });
    });
  } finally {
    await cdp.detach();
  }
}

/** Makes main's Open dialog answer each of `files` in turn, the last one after that. */
const stubOpen = (app: ElectronApplication, files: readonly string[]): Promise<void> => app.evaluate(({ dialog }, picks) => {
  const queue = [...picks];
  dialog.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [queue.length > 1 ? queue.shift()! : queue[0]!] })) as typeof dialog.showOpenDialog;
}, files);

const exportDialog = (overlay: Page): Locator => overlay.getByRole('dialog', { name: `Export ${TITLE}`, exact: true });
const summary = (overlay: Page): Locator => overlay.getByRole('dialog', { name: 'Import artifact', exact: true });
const landing = (chatId: string): RegExp => new RegExp(`^Saved to artifacts/${chatId.slice(0, 8)}…/${NAME}-[0-9a-f]{8}/$`);

/** Opens the tab's Export dialog: the toolbar's Export, or from More below 28rem. */
async function openExport(shell: Page, overlay: Page, width: number): Promise<void> {
  const toolbar = shell.getByRole('group', { name: 'Artifact toolbar' });
  if (width < 448) {
    await expect(toolbar.getByRole('button', { name: 'Export', exact: true })).toBeHidden();
    await toolbar.getByRole('button', { name: 'More actions', exact: true }).click();
    await overlay.getByRole('menuitem', { name: 'Export…', exact: true }).click();
  } else {
    await toolbar.getByRole('button', { name: 'Export', exact: true }).click();
  }
  await expect(exportDialog(overlay)).toBeVisible();
}

/** The folders under the target chat's artifacts folder. */
const importedFolders = (setup: Setup): string[] => {
  const dir = path.join(setup.artifacts, setup.targetId);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.startsWith(`${NAME}-`)) : [];
};

/** Exports the source's dashboard as a bundle from the selected source chat, at the tab's current width. */
async function exportBundle(setup: Setup, overlay: Page, width: number, file: string, includeState: boolean): Promise<void> {
  await answerSaveDialog(setup.app, file);
  await openExport(setup.shell, overlay, width);
  const dialog = exportDialog(overlay);
  await expect(dialog.getByRole('radio', { name: 'Damocles bundle', exact: true })).toBeChecked();
  const state = dialog.getByRole('checkbox', { name: 'Include saved state' });
  await expect(state).not.toBeChecked();
  if (includeState) await state.check();
  await dialog.getByRole('button', { name: 'Export bundle…', exact: true }).click();
  await expect(dialog).toBeHidden();
  const popup = await popupPage(setup.app, 30_000);
  await expect(popupToasts(popup).getByText(`Exported ${TITLE} to ${path.basename(file)}.`, { exact: true })).toBeVisible({ timeout: 60_000 });
}

for (const width of WIDTHS) {
  test(`a bundle exported from one chat imports into another with every version, the Imported badge and no grants, in a ${width} px pane`, async ({ foreground: _foreground, home, launch }) => {
    const stub = await startOpenAIStub();
    try {
      const s = await setup(home, launch, stub);
      const { app, shell } = s;
      const includeState = width !== 390;
      const file = path.join(home.root, BUNDLE_FILE);

      // The source chat's tab, at the journey's width: Export (from More in the narrow pane) writes the bundle.
      await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(s.targetId);
      expect(await shell.evaluate((id) => window.damoclesShell!.selectChat(id), s.sourceId)).toEqual({ ok: true });
      await setContentSize(app, 1900, 1000);
      await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
      await paneWidth(shell, tabStatus(shell), width);
      const overlay = await readyOverlay(app);
      await exportBundle(s, overlay, width, file, includeState);
      const entries = unzipSync(new Uint8Array(fs.readFileSync(file)));
      const bundle = JSON.parse(Buffer.from(entries['bundle.json']!).toString('utf8')) as Record<string, unknown>;
      expect(bundle).toMatchObject({ kind: 'artifact', schemaVersion: 1, title: TITLE, versions: 2, includesState: includeState, tools: [] });
      expect(Object.keys(entries).some((name) => name === 'state.json')).toBe(includeState);
      expect(Object.keys(entries).filter((name) => /^versions\/v\d+\.json$/.test(name)).sort()).toEqual(['versions/v1.json', 'versions/v2.json']);
      // No chat title of the source machine travels in the bundle.
      for (const [name, bytes] of Object.entries(entries)) if (name.startsWith('versions/v')) expect(Buffer.from(bytes).toString('utf8')).not.toContain(SOURCE);

      // The import journey in the target chat: the header's Artifacts, Import, the summary, Import into the chat.
      expect(await shell.evaluate((id) => window.damoclesShell!.selectChat(id), s.targetId)).toEqual({ ok: true });
      const target = await chatById(app, s.targetId);
      await expect(chatInput(target)).toBeVisible();
      await setPageSize(target, width, 900);
      await stubOpen(app, [file]);
      await target.getByRole('button', { name: /^Artifacts/ }).click();
      await expect(target.getByRole('button', { name: 'Import', exact: true })).toBeVisible();
      await target.getByRole('button', { name: 'Import', exact: true }).click();
      const dialog = summary(overlay);
      await expect(dialog).toBeVisible({ timeout: 60_000 });
      await expect(dialog.getByText(landing(s.targetId))).toBeVisible();
      await expect(dialog.getByText('Uses no tools', { exact: true })).toBeVisible();
      await expect(dialog.getByText(includeState ? 'Saved state: included' : 'Saved state: not included')).toBeVisible();
      await expect(dialog.getByText('2 versions', { exact: false })).toBeVisible();
      await dialog.getByRole('button', { name: `Import into ${TARGET}`, exact: true }).click();
      const popup = await popupPage(app, 30_000);
      const toast = popupToasts(popup).filter({ hasText: `Imported ${TITLE} into ${TARGET}.` });
      await expect(toast.first()).toBeVisible({ timeout: 60_000 });

      // On disk: a new folder with both versions under their numbers, an import version on top, imported set, no grants.
      await expect.poll(() => importedFolders(s)).toHaveLength(1);
      const landed = path.join(s.artifacts, s.targetId, importedFolders(s)[0]!);
      expect(versionsOnDisk(landed)).toEqual([1, 2, 3]);
      expect(readManifest(landed, 3)).toMatchObject({ source: 'import' });
      const meta = JSON.parse(fs.readFileSync(path.join(landed, 'meta.json'), 'utf8')) as { imported?: { file: string; originalTitle: string }; grants: unknown[] };
      expect(meta.imported).toMatchObject({ file: BUNDLE_FILE, originalTitle: TITLE });
      expect(meta.grants).toEqual([]);
      expect(fs.existsSync(path.join(landed, 'state.json'))).toBe(includeState);
      expect(fs.readFileSync(path.join(landed, 'index.html'), 'utf8')).toBe(PAGE('v2'));
      expect(fs.readFileSync(path.join(landed, 'assets', 'app.js'), 'utf8')).toBe(ASSET);

      // The gallery row and the tab the toast's Open opens show the Imported badge.
      // Import closes the panel as the system dialog opens; open again, it lists the copy with its badge.
      await target.getByRole('button', { name: /^Artifacts/ }).click();
      await expect(target.getByTestId('artifact-gallery-imported')).toHaveCount(1);
      await target.getByLabel('Search artifacts', { exact: true }).press('Escape');
      // Open shows the target chat first when another one is selected; focus lands on the artifact's tab in the strip.
      if (width !== 390) expect(await shell.evaluate((id) => window.damoclesShell!.selectChat(id), s.sourceId)).toEqual({ ok: true });
      await toast.first().getByRole('button', { name: 'Open', exact: true }).click();
      await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(s.targetId);
      await expect(shell.getByTestId('artifact-imported')).toBeVisible({ timeout: 30_000 });
      await expect(shell.getByTestId('artifact-imported')).toHaveText('Imported');
      await expect(shell.locator('[data-testid="editor-tab"][data-kind="artifact"][aria-selected="true"]', { hasText: TITLE })).toBeFocused();
      await expect.poll(() => focusedPage(app)).toBe('shell');
    } finally {
      await stub.close();
    }
  });
}

test('the export dialog offers saved state for a bundle and Standalone HTML but not PDF or Image, writes HTML, PDF and PNG, and a standalone page exported with saved state opens on it', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const s = await setup(home, launch, stub);
    const { app, shell } = s;
    expect(await shell.evaluate((id) => window.damoclesShell!.selectChat(id), s.sourceId)).toEqual({ ok: true });
    await setContentSize(app, 1900, 1000);
    await paneWidth(shell, tabStatus(shell), 1280);
    const overlay = await readyOverlay(app);
    const dialog = exportDialog(overlay);
    const state = dialog.getByRole('checkbox', { name: 'Include saved state' });
    const note = dialog.getByText('Outside Damocles, live data does not work, and what the page saves lasts only until it reloads.', { exact: true });

    await openExport(shell, overlay, 1280);
    await expect(state).toBeEnabled();
    await expect(note).toBeHidden();
    await state.check();
    await dialog.getByRole('radio', { name: 'Standalone HTML', exact: true }).check();
    await expect(state).toBeEnabled();
    await expect(state).toBeChecked();
    await expect(note).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Export HTML…', exact: true })).toBeVisible();
    await dialog.getByRole('radio', { name: 'PDF', exact: true }).check();
    await expect(state).toBeDisabled();
    await expect(state).not.toBeChecked();
    await expect(note).toBeHidden();
    await expect(dialog.getByRole('button', { name: 'Export PDF…', exact: true })).toBeVisible();
    await dialog.getByRole('radio', { name: 'Image', exact: true }).check();
    await expect(state).toBeDisabled();
    await expect(dialog.getByRole('button', { name: 'Export image…', exact: true })).toBeVisible();
    await dialog.getByRole('radio', { name: 'Damocles bundle', exact: true }).check();
    await expect(state).toBeEnabled();
    await expect(state).not.toBeChecked();
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(dialog).toBeHidden();

    const exportAs = async (radio: string, button: string, file: string, includeState = false): Promise<Buffer> => {
      await answerSaveDialog(app, file);
      await openExport(shell, overlay, 1280);
      await dialog.getByRole('radio', { name: radio, exact: true }).check();
      await expect(state).not.toBeChecked();
      if (includeState) await state.check();
      await dialog.getByRole('button', { name: button, exact: true }).click();
      const popup = await popupPage(app, 30_000);
      await expect(popupToasts(popup).getByText(`Exported ${TITLE} to ${path.basename(file)}.`, { exact: false })).toBeVisible({ timeout: 60_000 });
      return fs.readFileSync(file);
    };
    // A key the page never sets itself, so only an export's saved state brings it to a standalone page.
    expect(await inArtifactView<string>(app, 'damocles.state.set("seeded", "from the app").then(() => "saved")')).toBe('saved');
    const readSeed = 'damocles.state.get("seeded").then((value) => value ?? null)';
    const plainFile = path.join(home.root, `${NAME}.html`);
    const html = (await exportAs('Standalone HTML', 'Export HTML…', plainFile)).toString('utf8');
    expect(html).toContain('http-equiv="Content-Security-Policy"');
    expect(html).toContain("connect-src 'none'");
    expect(html).not.toContain('saved-marker');
    expect((await exportAs('PDF', 'Export PDF…', path.join(home.root, `${NAME}.pdf`))).subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect((await exportAs('Image', 'Export image…', path.join(home.root, `${NAME}.png`))).subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    const stateFile = path.join(home.root, `${NAME}-with-state.html`);
    const withState = (await exportAs('Standalone HTML', 'Export HTML…', stateFile, true)).toString('utf8');
    expect(withState).toContain('saved-marker');
    expect(withState).toContain("connect-src 'none'");

    // The standalone files opened in a browser window: the inlined script runs, the only request is the file itself, and only
    // the file exported with saved state starts from it.
    const loaded = await standaloneRun(app, 'e2e-standalone-file', plainFile, readSeed);
    expect(loaded.marks).toEqual({ asset: 'ran', net: 'blocked', heading: 'v2' });
    expect(loaded.read).toBeNull();
    expect(loaded.requests).toHaveLength(1);
    expect(loaded.requests[0]).toMatch(/^file:/);
    const seeded = await standaloneRun(app, 'e2e-standalone-state', stateFile, readSeed);
    expect(seeded.marks).toEqual({ asset: 'ran', net: 'blocked', heading: 'v2' });
    expect(seeded.read).toBe('from the app');
    expect(seeded.requests).toHaveLength(1);
    expect(seeded.requests[0]).toMatch(/^file:/);
  } finally {
    await stub.close();
  }
});

test('a standalone HTML export of a page whose module scripts import its assets runs the module graph opened from disk', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const { app } = await launch();
    const { tab: source, folder } = await chatWithSession(app, home);
    const shell = await shellPage(app);
    const artifact = path.join(folder, NAME);
    const page = ['<!doctype html>', '<html lang="en">', `<head><meta charset="utf-8"><title>${TITLE}</title></head>`, '<body><h1 id="heading">Modules</h1>', moduleScript('./assets/'), '</body></html>', ''].join('\n');
    await runTurn(source, stub, 'Show the dashboard', [
      ...Object.entries(MODULE_FILES).map(([name, content]) => call('write', { path: path.join(artifact, 'assets', name), content })),
      call('write', { path: path.join(artifact, 'index.html'), content: page }),
      { chunks: ['Made the dashboard.'] },
    ], 'Made the dashboard.');
    await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
    await expect.poll(() => inArtifactView<string | undefined>(app, 'document.body.dataset.lazy')).toBe('ran');
    await setContentSize(app, 1900, 1000);
    await paneWidth(shell, tabStatus(shell), 1280);
    const overlay = await readyOverlay(app);

    const file = path.join(home.root, `${NAME}.html`);
    await answerSaveDialog(app, file);
    await openExport(shell, overlay, 1280);
    const dialog = exportDialog(overlay);
    await dialog.getByRole('radio', { name: 'Standalone HTML', exact: true }).check();
    await dialog.getByRole('button', { name: 'Export HTML…', exact: true }).click();
    const popup = await popupPage(app, 30_000);
    await expect(popupToasts(popup).getByText(`Exported ${TITLE} to ${path.basename(file)}.`, { exact: false })).toBeVisible({ timeout: 60_000 });

    const win = await openFileWindow(app, 'e2e-standalone-modules', file);
    await expectModulesRan(win);
    expect((await win.requests()).every((url) => url.startsWith('file:'))).toBe(true);
    await win.close();
  } finally {
    await stub.close();
  }
});

test('an Image export of a 6,000 px page is one PNG as tall as the page, uncut', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const { app } = await launch();
    const { tab: source, folder } = await chatWithSession(app, home);
    const shell = await shellPage(app);
    const artifact = path.join(folder, NAME);
    // a top band, then a bottom band whose last row the image must hold, past the 4,000 px an earlier capture stopped at
    const page = [
      '<!doctype html>', '<html lang="en">', `<head><meta charset="utf-8"><title>${TITLE}</title><style>html, body { margin: 0; } div { display: block; }</style></head>`,
      '<body><div style="height: 5900px; background: rgb(240, 200, 40)"></div><div style="height: 100px; background: rgb(10, 120, 200)"></div></body></html>', '',
    ].join('\n');
    await runTurn(source, stub, 'Show the dashboard', [call('write', { path: path.join(artifact, 'index.html'), content: page }), { chunks: ['Made the dashboard.'] }], 'Made the dashboard.');
    await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
    await setContentSize(app, 1900, 1000);
    await paneWidth(shell, tabStatus(shell), 1280);
    const overlay = await readyOverlay(app);

    const file = path.join(home.root, `${NAME}.png`);
    await answerSaveDialog(app, file);
    await openExport(shell, overlay, 1280);
    const dialog = exportDialog(overlay);
    await dialog.getByRole('radio', { name: 'Image', exact: true }).check();
    await dialog.getByRole('button', { name: 'Export image…', exact: true }).click();
    const popup = await popupPage(app, 30_000);
    await expect(popupToasts(popup).getByText(`Exported ${TITLE} to ${path.basename(file)}.`, { exact: true })).toBeVisible({ timeout: 60_000 });
    const png = fs.readFileSync(file);
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([1280, 6000]);
    // the first and last rows' colors, read from the decoded image, so the slices were joined in order
    const rows = await app.evaluate(({ nativeImage }, target) => {
      const image = nativeImage.createFromPath(target);
      const { width, height } = image.getSize();
      const bitmap = image.toBitmap();
      const at = (row: number): number[] => [bitmap[(row * width + 10) * 4 + 2]!, bitmap[(row * width + 10) * 4 + 1]!, bitmap[(row * width + 10) * 4]!];
      return [at(0), at(height - 1)];
    }, file);
    expect(rows).toEqual([[240, 200, 40], [10, 120, 200]]);
  } finally {
    await stub.close();
  }
});

/** A GET of `url` from Node. */
function get(url: string): Promise<{ status: number; body: string; csp: string }> {
  return new Promise((resolve, reject) => {
    http.get(url, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), csp: String(response.headers['content-security-policy'] ?? '') }));
      response.on('error', reject);
    }).on('error', reject);
  });
}

test('Open in browser serves the standalone page without saved state from main\'s loopback server until the window\'s last tab of it closes', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const s = await setup(home, launch, stub);
    const { app, shell } = s;
    const opened = await recordOpenExternal(app);
    expect(await shell.evaluate((id) => window.damoclesShell!.selectChat(id), s.sourceId)).toEqual({ ok: true });
    await setContentSize(app, 1900, 1000);
    await paneWidth(shell, tabStatus(shell), 1280);

    await shell.getByRole('group', { name: 'Artifact toolbar' }).getByRole('button', { name: 'Open in browser', exact: true }).click();
    await expect.poll(opened, { timeout: 30_000 }).toHaveLength(1);
    const url = (await opened())[0]!;
    expect(new URL(url).hostname).toBe('127.0.0.1');
    const served = await get(url);
    expect(served.status).toBe(200);
    expect(served.body).toContain('<h1 id="heading">v2</h1>');
    expect(served.body).not.toContain('saved-marker');
    expect(served.csp).toContain("connect-src 'none'");

    // In a browser window: the inlined asset runs, its fetch is refused, and nothing but the page is requested.
    const loaded = await standaloneRun(app, 'e2e-standalone-served', url);
    expect(loaded.marks).toEqual({ asset: 'ran', net: 'blocked', heading: 'v2' });
    expect(loaded.requests).toEqual([url]);

    // The window's last tab of the artifact closes, and the token goes with it.
    await expect(artifactTabs(shell)).toHaveCount(1);
    await artifactTabs(shell).first().click();
    await pressKeys(app, '/shell/', 'W', [PRIMARY]);
    await expect(artifactTabs(shell)).toHaveCount(0);
    // A server with no page left may close its port, so a refused connection counts as gone too.
    await expect.poll(async () => (await get(url).catch(() => ({ status: 0 }))).status).not.toBe(200);
  } finally {
    await stub.close();
  }
});

test('a bad bundle names its cause and Choose another file leads to the summary; a bundle from a newer Damocles says so', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const s = await setup(home, launch, stub);
    const { app, shell } = s;
    const good = path.join(home.root, BUNDLE_FILE);
    expect(await shell.evaluate((id) => window.damoclesShell!.selectChat(id), s.sourceId)).toEqual({ ok: true });
    await setContentSize(app, 1900, 1000);
    await paneWidth(shell, tabStatus(shell), 1280);
    const overlay = await readyOverlay(app);
    await exportBundle(s, overlay, 1280, good, false);

    const bad = path.join(home.root, 'q3-roadmap.damocles-artifact');
    fs.writeFileSync(bad, 'not a zip archive');
    const newer = path.join(home.root, 'from-the-future.damocles-artifact');
    fs.writeFileSync(newer, zipSync({ 'bundle.json': strToU8(JSON.stringify({ kind: 'artifact', schemaVersion: 2, title: 'Future', exportedAt: Date.now(), appVersion: '99.0.0', versions: 1, includesState: false, tools: [] })) }));

    expect(await shell.evaluate((id) => window.damoclesShell!.selectChat(id), s.targetId)).toEqual({ ok: true });
    const target = await chatById(app, s.targetId);
    await stubOpen(app, [bad, good]);
    await target.getByRole('button', { name: /^Artifacts/ }).click();
    await target.getByRole('button', { name: 'Import', exact: true }).click();
    const failed = overlay.getByRole('alertdialog', { name: "This bundle can't be imported", exact: false });
    await expect(failed).toBeVisible({ timeout: 60_000 });
    await expect(failed.getByText(bad, { exact: true })).toBeVisible();
    await failed.getByRole('button', { name: 'Choose another file', exact: true }).click();
    await expect(summary(overlay)).toBeVisible({ timeout: 60_000 });
    await expect(summary(overlay).getByText(landing(s.targetId))).toBeVisible();
    await summary(overlay).getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(summary(overlay)).toBeHidden();
    expect(importedFolders(s)).toEqual([]);

    await stubOpen(app, [newer]);
    await target.getByRole('button', { name: /^Artifacts/ }).click();
    await target.getByRole('button', { name: 'Import', exact: true }).click();
    const newerDialog = overlay.getByRole('alertdialog', { name: 'Made by a newer Damocles', exact: false });
    await expect(newerDialog).toBeVisible({ timeout: 60_000 });
    await expect(newerDialog.getByRole('button', { name: 'Choose another file', exact: true })).toBeVisible();
    await newerDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(newerDialog).toBeHidden();
    expect(importedFolders(s)).toEqual([]);
  } finally {
    await stub.close();
  }
});

test('a bundle dropped on the chat and one the OS opened reach the same summary; an argument that is not an absolute path to a bundle file is ignored', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const s = await setup(home, launch, stub);
    const { app, shell } = s;
    const file = path.join(home.root, BUNDLE_FILE);
    expect(await shell.evaluate((id) => window.damoclesShell!.selectChat(id), s.sourceId)).toEqual({ ok: true });
    await setContentSize(app, 1900, 1000);
    await paneWidth(shell, tabStatus(shell), 1280);
    const overlay = await readyOverlay(app);
    await exportBundle(s, overlay, 1280, file, false);

    // A file dragged from the system over the chat shows its drop target; dropped, the target goes and the file's disk path
    // reaches main through the chat's bridge.
    expect(await shell.evaluate((id) => window.damoclesShell!.selectChat(id), s.targetId)).toEqual({ ok: true });
    const target = await chatById(app, s.targetId);
    await expect(chatInput(target)).toBeVisible();
    await systemFileDrag(app, target, file, async (drag) => {
      await drag('dragEnter');
      await drag('dragOver');
      await expect(target.getByTestId('artifact-bundle-drop')).toBeVisible();
      await expect(target.getByTestId('artifact-bundle-drop')).toContainText('Drop a Damocles bundle to import it');
      await drag('drop');
    });
    await expect(target.getByTestId('artifact-bundle-drop')).toBeHidden();
    await expect(summary(overlay)).toBeVisible({ timeout: 60_000 });
    await expect(summary(overlay).getByRole('button', { name: `Import into ${TARGET}`, exact: true })).toBeVisible();
    await summary(overlay).getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(summary(overlay)).toBeHidden();

    // Arguments that are no absolute path to an existing bundle file start nothing. Those without a bundle's name never reach the
    // path rule; main logs each of the others it ignored, so once all three are logged every argument was handled.
    const folderNamedLikeABundle = path.join(home.root, 'folder.damocles-artifact');
    fs.mkdirSync(folderNamedLikeABundle);
    const notBundles = ['--inspect', BUNDLE_FILE, path.join(home.root, 'missing.damocles-artifact'), folderNamedLikeABundle, path.join(home.root, `${NAME}.html`)];
    await app.evaluate(({ app: electronApp }, args) => {
      electronApp.emit('second-instance', { preventDefault: () => undefined }, [process.execPath, ...args], process.cwd());
    }, notBundles);
    const ignored = (): string[] => [...mainLog(home).matchAll(/\[bundles\] ignored an opened path: (\w+)/g)].map((match) => match[1]!).sort();
    await expect.poll(ignored, { timeout: 30_000 }).toEqual(['missing', 'notFile', 'notPath']);
    await expect(quickPick(overlay)).toHaveCount(0);
    await expect(summary(overlay)).toHaveCount(0);

    // An opened bundle file asks for the chat, the selected one first, then shows the same summary.
    await app.evaluate(({ app: electronApp }, picked) => {
      electronApp.emit('second-instance', { preventDefault: () => undefined }, [process.execPath, picked], process.cwd());
    }, file);
    await expect(quickPick(overlay)).toBeVisible({ timeout: 30_000 });
    const items = quickPick(overlay).getByTestId('quick-pick-item');
    await expect(items.first()).toContainText(TARGET);
    await items.filter({ hasText: TARGET }).first().click();
    await expect(summary(overlay)).toBeVisible({ timeout: 60_000 });
    await expect(summary(overlay).getByText(landing(s.targetId))).toBeVisible();
    await summary(overlay).getByRole('button', { name: `Import into ${TARGET}`, exact: true }).click();
    const popup = await popupPage(app, 30_000);
    await expect(popupToasts(popup).getByText(`Imported ${TITLE} into ${TARGET}.`, { exact: true }).first()).toBeVisible({ timeout: 60_000 });
    await expect.poll(() => importedFolders(s)).toHaveLength(1);
  } finally {
    await stub.close();
  }
});
