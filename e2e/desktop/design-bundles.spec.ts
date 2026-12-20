import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { unzipSync } from 'fflate';
import type { DesktopApp, LaunchOptions } from './support/app';
import { send } from './support/artifacts';
import { expectNoAxeViolations } from './support/axe';
import { approveDesign, DESIGN_APP, designChatPage, grounding, startDesignChat } from './support/design';
import { quickPick } from './support/editor';
import { activeChat, chatIdOf, expect, nextChat, selectChatPage, test } from './support/fixtures';
import { REPO_ROOT, seedStubModel, type HermeticHome } from './support/hermetic';
import { agentRequests, call, startOpenAIStub, type OpenAIStub } from './support/openai-stub';
import { readyOverlay } from './support/overlay';
import { openProjectChat, setPageSize } from './support/screenshots';
import { setContentSize } from './support/settings';
import { popupPage, popupToasts, pressKeys, PRIMARY, shellPage, shellState } from './support/shell';
import { chatRow, clickRowAction, cssString } from './support/shell-ui';
import { answerSaveDialog, awaitTurnEnd, chatInput, saveDialogDefaults } from './support/ui';

// Design export and import: the sidebar row's and the design header's Export design…, the export dialog and its toast, a
// bundle's import summary and the design chat it nests under the importing chat, and which versions can be exported.
// The system Save and Open dialogs are stubbed in main.

test.describe.configure({ timeout: 480_000 });

const TITLE = 'Dashboard redesign';
const SLUG = 'dashboard-redesign';
// The app titles a design chat "Design · <title>"; the prototype's row shows the bare title.
const DESIGN_CHAT = `Design · ${TITLE}`;
const SOURCE = 'Flaky test triage';
const TARGET = 'Release planning';
// The pane widths each journey runs at: the design's base breakpoint and its xl layout.
const WIDTHS = [390, 1280] as const;
// A bundle names the Damocles release that wrote it, package.json's version, not the Electron runtime's.
const APP_VERSION = (JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as { version: string }).version;
const UNEXPORTABLE = 'Finished before Damocles kept version files';
const SCREEN_FILE = path.join('screens', 'S1-contacts.html');

const DESIGN_MD = [
  '---',
  'app: Laravel 11, Inertia, Vue 3, Tailwind 4',
  'viewports:',
  '  primary: xl',
  '  checked: [sm, xl]',
  '  journey: []',
  '---',
  '# Dashboard',
  '',
  'S1 lists contacts in a table with a search field and an Add contact button.',
  '',
].join('\n');

const screen = (name: string): string => [
  '<!doctype html>',
  '<html lang="en" data-ds-screen="S1" data-ds-states="default empty">',
  '<head><meta charset="utf-8"><title>Contacts</title><link rel="stylesheet" href="../tokens.css"></head>',
  '<body><main>',
  '<h1 style="color: var(--color-primary)">Contacts</h1>',
  '<input data-ds-component="Input" aria-label="Search contacts">',
  '<button data-ds-component="Button" data-ds-decision="D1">Add contact</button>',
  `<table data-ds-component="Table"><tr><td data-ds-bind="Contact.name">${name}</td></tr></table>`,
  '<p data-ds-state-only="empty">No contacts yet</p>',
  '</main></body></html>',
  '',
].join('\n');
const SAMPLES = ['Ada Lovelace', 'Grace Hopper', 'Katherine Johnson'] as const;

const MIB = 1024 * 1024;
// 3.1 MiB, so the estimate with references reads "3.1 MB" while the version's own files stay under 50 KiB.
const REFERENCE_BYTES = Math.round(3.1 * MIB);
const REFERENCE_ESTIMATE = 'Bundle about 3.1 MB';
// A 1 × 1 PNG; the reference is this image with a private chunk of random bytes before its IEND.
const SMALL_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function referencePng(bytes: number): Buffer {
  const head = SMALL_PNG.subarray(0, SMALL_PNG.length - 12);
  const end = SMALL_PNG.subarray(SMALL_PNG.length - 12);
  const type = Buffer.from('prVt', 'latin1');
  const data = Buffer.from(Array.from({ length: bytes - SMALL_PNG.length - 12 }, () => Math.floor(Math.random() * 256)));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([type, data])));
  return Buffer.concat([head, length, type, data, crc, end]);
}

/**
 * Saves R1 into the design folder as core saves an image attached in the design chat; a pasted image is resized by the
 * composer, which would leave the estimate's size to chance.
 */
function saveReference(folder: string): void {
  const png = referencePng(REFERENCE_BYTES);
  fs.mkdirSync(path.join(folder, 'references'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'references', 'R1.png'), png);
  fs.writeFileSync(path.join(folder, 'references', 'R1.json'), JSON.stringify({ schemaVersion: 1, image: 'references/R1.png', userEntryId: USER_ENTRY, sha256: crypto.createHash('sha256').update(png).digest('hex') }));
}

// The design chat's session entry that R1 came from; no bundle may carry it.
const USER_ENTRY = 'e2e-user-entry';

type Launch = (options?: LaunchOptions) => Promise<DesktopApp>;

interface Setup {
  readonly desktop: DesktopApp;
  readonly app: ElectronApplication;
  readonly shell: Page;
  readonly parent: Page;
  readonly design: Page;
  readonly folder: string;
  readonly parentId: string;
  readonly designChatId: string;
}

const resultCards = (tab: Page): Locator => tab.getByTestId('design-result-card');
const finishedCards = (tab: Page, version: number): Locator => resultCards(tab).filter({ has: tab.getByTestId('design-result-title').getByText(`Design finished · v${version}`, { exact: true }) });
const importedCards = (tab: Page, version: number): Locator => resultCards(tab).filter({ has: tab.getByTestId('design-result-title').getByText(`Design imported · v${version}`, { exact: true }) });

/** The designer finishes the next version from a message; the main chat reads it in one run. */
async function finishVersion(design: Page, main: Page, stub: OpenAIStub, folder: string, version: number, sample: string): Promise<void> {
  stub.replies.push(
    call('write', { path: path.join(folder, SCREEN_FILE), content: screen(sample) }),
    call('FinishDesign', { summary: `The contacts list page with ${sample}.` }),
    { chunks: [`Read design v${version} with ${sample}.`] },
  );
  await send(design, `Use ${sample} as the sample contact`);
  await approveDesign(design);
  await expect(design.getByTestId('design-header-version')).toHaveText(`v${version}`);
  await awaitTurnEnd(design);
  await expect(main.getByText(`Read design v${version} with ${sample}.`, { exact: true })).toBeVisible({ timeout: 60_000 });
  await awaitTurnEnd(main);
}

/**
 * A main chat titled SOURCE whose design chat finished v1 and v2 (Ada Lovelace, then Grace Hopper). With `reference`, R1 is
 * saved before v2, so v2 carries it.
 */
async function setup(home: HermeticHome, launch: Launch, stub: OpenAIStub, reference: boolean): Promise<Setup> {
  seedStubModel(home, stub.baseUrl);
  fs.cpSync(DESIGN_APP, home.project, { recursive: true });
  const desktop = await launch();
  const { app } = desktop;
  const shell = await shellPage(app);
  const parent = await openProjectChat(app, home.project);
  // Tall enough that the virtualized transcripts keep every card of the runs mounted.
  await setPageSize(parent, 900, 6000);
  const { design, folder } = await startDesignChat(app, parent, stub, home, {
    fidelity: 'Static mockup',
    title: TITLE,
    script: (dir) => [
      ...grounding(dir, DESIGN_MD),
      call('write', { path: path.join(dir, SCREEN_FILE), content: screen(SAMPLES[0]) }),
      call('FinishDesign', { summary: 'The contacts list page.' }),
      { chunks: ['Read design v1.'] },
    ],
  });
  await setPageSize(design, 900, 6000);
  await approveDesign(design);
  await expect(design.getByTestId('design-header-version')).toHaveText('v1');
  await awaitTurnEnd(design);
  await expect(parent.getByText('Read design v1.', { exact: true })).toBeVisible({ timeout: 60_000 });
  await awaitTurnEnd(parent);
  if (reference) saveReference(folder);
  await finishVersion(design, parent, stub, folder, 2, SAMPLES[1]);

  const parentId = await chatIdOf(app, parent);
  const designChatId = await chatIdOf(app, design);
  expect(path.basename(path.dirname(folder))).toBe(parentId);
  expect(await shell.evaluate(([id, title]) => window.damoclesShell!.renameChat(id, title), [parentId, SOURCE] as const)).toEqual({ ok: true });
  await expect(chatRow(shell, designChatId).getByTestId('chat-title')).toHaveText(DESIGN_CHAT);
  return { desktop, app, shell, parent, design, folder, parentId, designChatId };
}

/** A second chat of the project, titled TARGET, that bundles are imported into. */
async function targetChat(s: Setup): Promise<{ target: Page; targetId: string }> {
  const projectKey = (await shellState(s.app)).selected.projectKey!;
  const opened = nextChat(s.app, [s.parent, s.design]);
  await s.shell.evaluate((key) => window.damoclesShell!.newChat(key), projectKey);
  const target = await opened;
  await send(target, 'Start planning');
  let targetId: string | undefined;
  await expect.poll(async () => {
    targetId = (await shellState(s.app)).selected.chatId;
    return targetId !== undefined && !targetId.startsWith('new:') && targetId !== s.parentId && targetId !== s.designChatId;
  }, { timeout: 60_000 }).toBe(true);
  await awaitTurnEnd(target);
  expect(await s.shell.evaluate(([id, title]) => window.damoclesShell!.renameChat(id, title), [targetId!, TARGET] as const)).toEqual({ ok: true });
  return { target, targetId: targetId! };
}

/** Makes main's Open dialog answer `file`. */
const stubOpen = (app: ElectronApplication, file: string): Promise<void> => app.evaluate(({ dialog }, pick) => {
  dialog.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [pick] })) as typeof dialog.showOpenDialog;
}, file);

const exportDialog = (overlay: Page): Locator => overlay.getByRole('dialog', { name: `Export ${TITLE}`, exact: true });
const summaryDialog = (overlay: Page): Locator => overlay.getByRole('dialog', { name: 'Import design', exact: true });
const bundleName = (version: number): string => `${SLUG}-v${version}.damocles-design`;
const exportedToast = (version: number): string => `Exported ${TITLE} v${version} to ${bundleName(version)}`;
const stateDir = (folder: string): string => path.join(path.dirname(folder), '.state', path.basename(folder));
const versionRecord = (folder: string, version: number): string => path.join(stateDir(folder), 'versions', `v${version}.json`);

/** A design chat row's Actions menu, then Export design…; by default the row of the StartDesign design chat. */
async function exportFromRow(s: Setup, overlay: Page, chatId = s.designChatId): Promise<void> {
  // The prototype keeps the row's Actions button in view; the app shows it on hover, beside Rename, Tag and Delete.
  await clickRowAction(s.shell, chatId, 'menu');
  await expect(overlay.getByRole('menuitem', { name: 'Export design…', exact: true })).toBeVisible();
  await overlay.getByRole('menuitem', { name: 'Export design…', exact: true }).click();
  await expect(exportDialog(overlay)).toBeVisible({ timeout: 30_000 });
}

/** Export bundle… in the open dialog, the Save dialog answering `file`, then the toast. */
async function confirmExport(app: ElectronApplication, overlay: Page, file: string, version: number): Promise<void> {
  await answerSaveDialog(app, file);
  await exportDialog(overlay).getByRole('button', { name: 'Export bundle…', exact: true }).click();
  await expect(exportDialog(overlay)).toBeHidden();
  const popup = await popupPage(app, 60_000);
  await expect(popupToasts(popup).getByText(exportedToast(version), { exact: true }).first()).toBeVisible({ timeout: 60_000 });
  expect(path.basename((await saveDialogDefaults(app)).at(-1)!)).toBe(bundleName(version));
  // An earlier export's toast can still show the same text; main writes through a temp file and a rename.
  await expect.poll(() => fs.existsSync(file), { timeout: 60_000 }).toBe(true);
}

type Entries = Record<string, Uint8Array>;
const readBundle = (file: string): Entries => unzipSync(new Uint8Array(fs.readFileSync(file)));
const text = (entries: Entries, name: string): string => Buffer.from(entries[name]!).toString('utf8');
const versionEntries = (entries: Entries): string[] => Object.keys(entries).filter((name) => /^versions\/v\d+\.json$/.test(name)).sort();

/** A bundle of `version` whose screen is `sample`, carrying the history up to it and no source chat identity. */
function expectBundle(s: Setup, entries: Entries, version: number, sample: string, references: boolean): void {
  expect(JSON.parse(text(entries, 'bundle.json'))).toMatchObject({ kind: 'design', schemaVersion: 1, title: TITLE, version, originalDesignId: expect.stringMatching(/^[0-9a-f]{32}$/) });
  expect(text(entries, 'files/screens/S1-contacts.html')).toBe(screen(sample));
  expect(versionEntries(entries)).toEqual(Array.from({ length: version }, (_, index) => `versions/v${index + 1}.json`));
  expect(Object.keys(entries).some((name) => name.startsWith('files/references/'))).toBe(references);
  expect(text(entries, 'decisions.json')).toContain('Static mockup');
  for (const name of ['bundle.json', ...versionEntries(entries), 'decisions.json', ...(references ? ['files/references/R1.json'] : [])]) {
    const body = text(entries, name);
    for (const identity of [s.parentId, s.designChatId, SOURCE, USER_ENTRY]) expect(body, `${name} names ${identity}`).not.toContain(identity);
  }
  for (const name of versionEntries(entries)) expect(JSON.parse(text(entries, name))).toMatchObject({ designId: '', sessionId: '', toolCallId: '' });
  if (references) expect((JSON.parse(text(entries, 'files/references/R1.json')) as { userEntryId?: string }).userEntryId ?? '').toBe('');
}

/** The import summary of a bundle exported today, read through the target chat's Artifacts › Import. */
async function openImportSummary(app: ElectronApplication, target: Page, overlay: Page, file: string): Promise<Locator> {
  // The prototype's "Choose a bundle" is the system Open dialog, stubbed in main.
  await stubOpen(app, file);
  await target.getByRole('button', { name: /^Artifacts/ }).click();
  await expect(target.getByRole('button', { name: 'Import', exact: true })).toBeVisible();
  await target.getByRole('button', { name: 'Import', exact: true }).click();
  const dialog = summaryDialog(overlay);
  await expect(dialog).toBeVisible({ timeout: 60_000 });
  return dialog;
}

/** What the summary says of a bundle of v1..v`version` with one decision, exported today from this app. */
async function expectSummary(dialog: Locator, file: string, chat: string, chatId: string, version: number, references: boolean): Promise<void> {
  const bundle = JSON.parse(text(readBundle(file), 'bundle.json')) as { exportedAt: number; appVersion: string };
  expect(bundle.appVersion).toBe(APP_VERSION);
  const date = new Intl.DateTimeFormat('en', { dateStyle: 'medium' }).format(bundle.exportedAt);
  await expect(dialog.getByRole('heading', { name: TITLE, exact: true })).toBeVisible();
  await expect(dialog.getByText(`${version} versions`, { exact: true })).toBeVisible();
  await expect(dialog.getByText('1 decision', { exact: true })).toBeVisible();
  await expect(dialog.getByText(`Version history: v1 to v${version}`, { exact: true })).toBeVisible();
  await expect(dialog.getByText(`References and markup: ${references ? 'included' : 'not included'}`, { exact: true })).toBeVisible();
  await expect(dialog.getByText(`Exported ${date} · Damocles ${bundle.appVersion}`, { exact: true })).toBeVisible();
  await expect(dialog.getByText(new RegExp(`^Saved to designs/${chatId.slice(0, 8)}…/${SLUG}-i[0-9a-f]{8}/$`))).toBeVisible();
  await expect(dialog.getByText(`Creates a design chat under ${chat}.`, { exact: true })).toBeVisible();
}

/** The one design folder an import landed under `chatId`. */
function importedFolder(home: HermeticHome, chatId: string): string {
  const dir = path.join(home.damoclesDir, 'designs', chatId);
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => new RegExp(`^${SLUG}-i[0-9a-f]{8}$`).test(name)) : [];
  expect(names).toHaveLength(1);
  return path.join(dir, names[0]!);
}

/**
 * Import design: the design chat opens nested under `chatId` with the bundle's decisions and v`version`, and no run starts;
 * the importing chat gets that version's card, which the caller counts. Resolves the design chat's page and folder.
 */
async function importDesign(s: Setup, home: HermeticHome, stub: OpenAIStub, dialog: Locator, main: Page, chat: string, chatId: string, known: readonly Page[], version: number, file: string): Promise<{ imported: Page; folder: string }> {
  const requests = agentRequests(stub).length;
  await dialog.getByRole('button', { name: 'Import design', exact: true }).click();
  await expect(dialog).toBeHidden();
  const popup = await popupPage(s.app, 60_000);
  await expect(popupToasts(popup).getByText(`Created the design chat ${TITLE} under ${chat}.`, { exact: true }).first()).toBeVisible({ timeout: 60_000 });
  const imported = await designChatPage(s.app, known);
  await setPageSize(imported, 900, 6000);
  const nested = s.shell.locator(`[data-chat-id]:not([data-chat-id=${cssString(s.designChatId)}])[data-nested="true"][data-design-of=${cssString(chatId)}]`).filter({ hasText: TITLE });
  await expect(nested).toHaveCount(1);
  await expect(nested.getByTestId('chat-design-icon')).toBeVisible();
  const d1 = imported.getByTestId('design-decisions').locator('[data-decision-id="D1"]');
  await expect(d1).toContainText('Fidelity');
  await expect(d1).toContainText('Static mockup');
  await expect(imported.getByTestId('design-header-version')).toHaveText(`v${version}`);
  await awaitTurnEnd(imported);
  await awaitTurnEnd(main);
  expect(agentRequests(stub).length).toBe(requests);

  const folder = importedFolder(home, chatId);
  expect(fs.readFileSync(path.join(folder, SCREEN_FILE), 'utf8')).toBe(screen(SAMPLES[version - 1]!));
  const link = JSON.parse(fs.readFileSync(path.join(stateDir(folder), 'link.json'), 'utf8')) as { imported?: { file: string; originalDesignId: string } };
  const { originalDesignId } = JSON.parse(text(readBundle(file), 'bundle.json')) as { originalDesignId: string };
  expect(link.imported).toEqual({ file: path.basename(file), originalDesignId });
  for (let n = 1; n <= version; n++) expect(fs.existsSync(versionRecord(folder, n))).toBe(true);
  return { imported, folder };
}

for (const width of WIDTHS) {
  test(`a design exported from the sidebar and the design header imports as a design chat under another chat, whose next version reaches it, in a ${width} px pane`, async ({ foreground: _foreground, home, launch }) => {
    const stub = await startOpenAIStub();
    try {
      const s = await setup(home, launch, stub, true);
      const { app } = s;
      await setContentSize(app, 1900, 1000);
      await setPageSize(s.design, width, 900);
      const overlay = await readyOverlay(app);
      const file = path.join(home.root, bundleName(2));

      // The journey: the design chat row's Actions, Export design…, the latest version, references in, the estimate, Export bundle….
      await exportFromRow(s, overlay);
      const dialog = exportDialog(overlay);
      await expect(dialog.getByLabel('Version', { exact: true })).toHaveValue('2');
      const references = dialog.getByRole('checkbox', { name: 'Include reference images and markup feedback', exact: true });
      await expect(references).not.toBeChecked();
      await expect(dialog.getByText(/^Bundle about \d+(\.\d)? kB$/)).toBeVisible();
      await expectNoAxeViolations(overlay, '[role="dialog"]');
      await references.click();
      await expect(references).toBeChecked();
      await expect(dialog.getByText(REFERENCE_ESTIMATE, { exact: true })).toBeVisible();
      await confirmExport(app, overlay, file, 2);
      expectBundle(s, readBundle(file), 2, SAMPLES[1], true);
      expect(Buffer.from(readBundle(file)['files/references/R1.png']!).length).toBe(REFERENCE_BYTES);

      // The design header's folder menu exports too, with references left out by default.
      const fromHeader = path.join(home.root, 'from-header', bundleName(2));
      fs.mkdirSync(path.dirname(fromHeader));
      await selectChatPage(app, s.design);
      await s.design.getByTestId('design-header-folder').click();
      await s.design.getByRole('menuitem', { name: 'Export design…', exact: true }).click();
      await expect(dialog).toBeVisible({ timeout: 30_000 });
      await expect(dialog.getByLabel('Version', { exact: true })).toHaveValue('2');
      await expect(references).not.toBeChecked();
      await confirmExport(app, overlay, fromHeader, 2);
      expectBundle(s, readBundle(fromHeader), 2, SAMPLES[1], false);

      // Import into another chat: the summary, then Import design nests a design chat under it with the decisions.
      const { target, targetId } = await targetChat(s);
      await expect(chatInput(target)).toBeVisible();
      await setPageSize(target, width, 900);
      const summary = await openImportSummary(app, target, overlay, file);
      await expectSummary(summary, file, TARGET, targetId, 2, true);
      await expectNoAxeViolations(overlay, '[role="dialog"]');
      const { imported, folder } = await importDesign(s, home, stub, summary, target, TARGET, targetId, [s.parent, s.design, target], 2, file);
      await expect(importedCards(target, 2)).toHaveCount(1);
      await expect(finishedCards(target, 2)).toHaveCount(0);
      expect(fs.statSync(path.join(folder, 'references', 'R1.png')).size).toBe(REFERENCE_BYTES);

      // Its next FinishDesign numbers past the bundle's last version and reaches the importing chat, not the exporter.
      await setPageSize(target, 900, 6000);
      await finishVersion(imported, target, stub, folder, 3, SAMPLES[2]);
      await expect(finishedCards(target, 3)).toHaveCount(1);
      await expect(resultCards(s.parent)).toHaveCount(2);
      expect(stub.replies).toHaveLength(0);
      await expect(imported.getByText(/^Echo: /)).toHaveCount(0);
    } finally {
      await stub.close();
    }
  });
}

test('a design imported into the chat that made it nests beside its own design, and both deliver their next version there', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const s = await setup(home, launch, stub, false);
    const { app } = s;
    await setContentSize(app, 1900, 1000);
    const overlay = await readyOverlay(app);
    const file = path.join(home.root, bundleName(2));
    await exportFromRow(s, overlay);
    await confirmExport(app, overlay, file, 2);

    const summary = await openImportSummary(app, s.parent, overlay, file);
    await expectSummary(summary, file, SOURCE, s.parentId, 2, false);
    const { imported, folder } = await importDesign(s, home, stub, summary, s.parent, SOURCE, s.parentId, [s.parent, s.design], 2, file);
    await expect(s.shell.locator(`[data-chat-id][data-nested="true"][data-design-of=${cssString(s.parentId)}]`)).toHaveCount(2);
    // The import's v2 card sits beside the own design's and says it was imported.
    await expect(finishedCards(s.parent, 2)).toHaveCount(1);
    await expect(importedCards(s.parent, 2)).toHaveCount(1);

    // The imported design chat has its bundle's versions at once: its row and its header both offer Export design….
    // The bundle's last version exports from the files it brought; earlier ones came without theirs.
    const version = exportDialog(overlay).getByLabel('Version', { exact: true });
    await exportFromRow(s, overlay, await chatIdOf(app, imported));
    await expect(version).toHaveValue('2');
    await expect(version.locator('option[value="1"]')).toBeDisabled();
    await expect(version.locator('option[value="1"]')).toContainText('This version came in a bundle without its files.');
    await exportDialog(overlay).getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(exportDialog(overlay)).toBeHidden();
    await selectChatPage(app, imported);
    await imported.getByTestId('design-header-folder').click();
    await imported.getByRole('menuitem', { name: 'Export design…', exact: true }).click();
    await expect(exportDialog(overlay)).toBeVisible({ timeout: 30_000 });
    await expect(version).toHaveValue('2');
    await exportDialog(overlay).getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(exportDialog(overlay)).toBeHidden();

    await finishVersion(imported, s.parent, stub, folder, 3, SAMPLES[2]);
    await expect(finishedCards(s.parent, 3)).toHaveCount(1);
    // A chat's list id is `new:<panel>` until its session file is written, so it is read again.
    await exportFromRow(s, overlay, await chatIdOf(app, imported));
    await expect(exportDialog(overlay).getByLabel('Version', { exact: true })).toHaveValue('3');
    await exportDialog(overlay).getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(exportDialog(overlay)).toBeHidden();
    // The own design's StartDesign folder keeps delivering after the import.
    await finishVersion(s.design, s.parent, stub, s.folder, 3, SAMPLES[0]);
    await expect(finishedCards(s.parent, 3)).toHaveCount(2);
    expect(stub.replies).toHaveLength(0);
    await expect(s.parent.getByText(/^Echo: /)).toHaveCount(0);
  } finally {
    await stub.close();
  }
});

test('an older version exports from its stored files after the folder changed; the latest without stored files is disabled once the folder moves on', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const s = await setup(home, launch, stub, false);
    const { app, design } = s;
    await setContentSize(app, 1900, 1000);
    const overlay = await readyOverlay(app);
    const dialog = exportDialog(overlay);
    const version = dialog.getByLabel('Version', { exact: true });

    // v2 as a version finished before Damocles kept version files: its record names no files.
    const record = JSON.parse(fs.readFileSync(versionRecord(s.folder, 2), 'utf8')) as Record<string, unknown>;
    expect(record['files']).toBeDefined();
    delete record['files'];
    fs.writeFileSync(versionRecord(s.folder, 2), JSON.stringify(record, null, 2));

    // While the folder still matches v2, the palette's Design: Export Design… exports it from the folder; it acts on the selected design chat.
    await selectChatPage(app, design);
    await pressKeys(app, '/shell/', 'P', [PRIMARY, 'shift']);
    await expect(quickPick(overlay)).toBeVisible();
    await overlay.getByTestId('quick-pick-input').fill('>Export Design');
    await quickPick(overlay).getByTestId('quick-pick-item').filter({ hasText: 'Design: Export Design…' }).first().click();
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    await expect(version).toHaveValue('2');
    await expect(version.locator('option[value="2"]')).toBeEnabled();
    const latest = path.join(home.root, bundleName(2));
    await confirmExport(app, overlay, latest, 2);
    expectBundle(s, readBundle(latest), 2, SAMPLES[1], false);

    // The designer changes the screen without finishing a version.
    stub.replies.push(call('write', { path: path.join(s.folder, SCREEN_FILE), content: screen('Draft contact') }), { chunks: ['Drafted a new sample.'] });
    await send(design, 'Try another sample contact');
    await expect(design.getByText('Drafted a new sample.', { exact: true })).toBeVisible({ timeout: 60_000 });
    await awaitTurnEnd(design);
    await expect(resultCards(s.parent)).toHaveCount(2);

    // v2 now has neither stored files nor a matching folder; v1 still exports from its stored files.
    await exportFromRow(s, overlay);
    const v2 = version.locator('option[value="2"]');
    await expect(v2).toBeDisabled();
    await expect(v2).toContainText(UNEXPORTABLE);
    await expect(version.locator('option[value="1"]')).toBeEnabled();
    await expect(version).toHaveValue('1');
    await expectNoAxeViolations(overlay, '[role="dialog"]');
    const older = path.join(home.root, bundleName(1));
    await confirmExport(app, overlay, older, 1);
    expectBundle(s, readBundle(older), 1, SAMPLES[0], false);
    expect(fs.readFileSync(path.join(s.folder, SCREEN_FILE), 'utf8')).toBe(screen('Draft contact'));
  } finally {
    await stub.close();
  }
});

test('an imported design chat keeps its decisions and versions across a restart before its first run', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const s = await setup(home, launch, stub, false);
    await setContentSize(s.app, 1900, 1000);
    const overlay = await readyOverlay(s.app);
    const file = path.join(home.root, bundleName(2));
    await exportFromRow(s, overlay);
    await confirmExport(s.app, overlay, file, 2);
    const summary = await openImportSummary(s.app, s.parent, overlay, file);
    const { folder } = await importDesign(s, home, stub, summary, s.parent, SOURCE, s.parentId, [s.parent, s.design], 2, file);
    await s.desktop.close();

    const { app } = await launch();
    const shell = await shellPage(app);
    const nested = shell.locator(`[data-chat-id]:not([data-chat-id=${cssString(s.designChatId)}])[data-nested="true"][data-design-of=${cssString(s.parentId)}]`);
    await expect(nested).toHaveCount(1, { timeout: 60_000 });
    await nested.click();
    await expect(nested).toHaveAttribute('aria-selected', 'true');
    const imported = await activeChat(app);
    await expect(imported.getByTestId('design-header-version')).toHaveText('v2');
    await expect(imported.getByTestId('design-decisions').locator('[data-decision-id="D1"]')).toContainText('Static mockup');
    expect(fs.existsSync(path.join(folder, SCREEN_FILE))).toBe(true);
  } finally {
    await stub.close();
  }
});
