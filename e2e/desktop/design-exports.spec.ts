import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFString, type PDFPage, type PDFRef } from '@cantoo/pdf-lib';
import { unzipSync } from 'fflate';
import type { DesktopApp, LaunchOptions } from './support/app';
import { send } from './support/artifacts';
import { expectNoAxeViolations } from './support/axe';
import { approveDesign, DESIGN_APP, grounding, startDesignChat } from './support/design';
import { finishedStaticDesign, seedDesignProject, staticScreen } from './support/design-exports';
import { expectModulesRan, MODULE_FILES, moduleScript, openFileWindow, unzipTo } from './support/exported-pages';
import { chatIdOf, expect, test } from './support/fixtures';
import { seedStubModel, type HermeticHome } from './support/hermetic';
import { call, startOpenAIStub, type OpenAIStub } from './support/openai-stub';
import { readyOverlay } from './support/overlay';
import { openProjectChat, setPageSize } from './support/screenshots';
import { setContentSize } from './support/settings';
import { popupPage, popupToasts, shellPage } from './support/shell';
import { clickRowAction } from './support/shell-ui';
import { answerSaveDialog, awaitTurnEnd, saveDialogDefaults } from './support/ui';

// A design exported as standalone HTML: the export dialog's Standalone HTML format, the zip of an index and one page per screen
// and state, a one-page export saved as the page itself, and the pages opened from disk, where links between screens work,
// state pages show only their blocks and an interactive page's module graph runs; as PNG images, one per screen and size; and
// as one PDF, a page per screen, state and size with a bookmark each. The system Save dialog is stubbed in main.

test.describe.configure({ timeout: 600_000 });

const TITLE = 'Dashboard redesign';
const SLUG = 'dashboard-redesign';
const S1 = 'screens/S1-contacts.html';
const S2 = 'screens/S2-details.html';
const S1_TITLE = 'Contacts';
const S2_TITLE = 'Details';

const DESIGN_MD = ['---', 'app: Laravel 11, Inertia, Vue 3, Tailwind 4', 'viewports:', '  primary: xl', '  checked: [xl]', '  journey: [xl]', '---', '# Dashboard', '', 'S1 lists contacts and links to S2.', ''].join('\n');

// S1 declares an empty state, links to S2 and runs a module graph from shared/; S2 links back.
const screen1 = (heading: string): string => [
  '<!doctype html>',
  '<html lang="en" data-ds-screen="S1" data-ds-states="default empty">',
  `<head><meta charset="utf-8"><title>${S1_TITLE}</title><link rel="stylesheet" href="../tokens.css"></head>`,
  '<body><main>',
  `<h1 id="heading">${heading}</h1>`,
  '<a href="S2-details.html">Open details</a>',
  '<table data-ds-component="Table"><tr><td data-ds-bind="Contact.name">Ada Lovelace</td></tr></table>',
  '<p id="empty" data-ds-state-only="empty">No contacts yet</p>',
  moduleScript('../shared/'),
  '</main></body></html>',
  '',
].join('\n');
const SCREEN_2 = [
  '<!doctype html>',
  '<html lang="en" data-ds-screen="S2" data-ds-states="default">',
  `<head><meta charset="utf-8"><title>${S2_TITLE}</title><link rel="stylesheet" href="../tokens.css"></head>`,
  '<body><main>',
  '<h1 id="heading">Details</h1>',
  '<a href="S1-contacts.html">Back to contacts</a>',
  '</main></body></html>',
  '',
].join('\n');

const journey = (screen: string, link: string) => call('PreviewJourney', {
  screen,
  steps: [{ action: 'assert', target: { role: 'link', name: link }, expect: { visible: true } }],
  untested: ['Following the link'],
});

type Launch = (options?: LaunchOptions) => Promise<DesktopApp>;

interface Setup {
  readonly app: ElectronApplication;
  readonly shell: Page;
  readonly parent: Page;
  readonly design: Page;
  readonly folder: string;
  readonly designChatId: string;
}

/** An interactive design chat that finished v1 (S1 "Contacts v1") and v2 (S1 "Contacts v2"), each read by the main chat. */
async function setup(home: HermeticHome, launch: Launch, stub: OpenAIStub): Promise<Setup> {
  seedStubModel(home, stub.baseUrl, ['text', 'image']);
  fs.cpSync(DESIGN_APP, home.project, { recursive: true });
  const { app } = await launch();
  const shell = await shellPage(app);
  const parent = await openProjectChat(app, home.project);
  await setPageSize(parent, 900, 6000);
  const { design, folder } = await startDesignChat(app, parent, stub, home, {
    fidelity: 'Interactive prototype',
    title: TITLE,
    script: (dir) => [
      ...grounding(dir, DESIGN_MD),
      ...Object.entries(MODULE_FILES).map(([name, content]) => call('write', { path: path.join(dir, 'shared', name), content })),
      call('write', { path: path.join(dir, S1), content: screen1('Contacts v1') }),
      call('write', { path: path.join(dir, S2), content: SCREEN_2 }),
      journey(S1, 'Open details'),
      journey(S2, 'Back to contacts'),
      call('FinishDesign', { summary: 'Contacts and details.' }),
      { chunks: ['Read design v1.'] },
    ],
  });
  await setPageSize(design, 900, 6000);
  await approveDesign(design);
  await expect(design.getByTestId('design-header-version')).toHaveText('v1');
  await awaitTurnEnd(design);
  await expect(parent.getByText('Read design v1.', { exact: true })).toBeVisible({ timeout: 60_000 });
  await awaitTurnEnd(parent);

  stub.replies.push(
    call('write', { path: path.join(folder, S1), content: screen1('Contacts v2') }),
    journey(S1, 'Open details'),
    call('FinishDesign', { summary: 'Contacts retitled.' }),
    { chunks: ['Read design v2.'] },
  );
  await send(design, 'Retitle the contacts');
  await approveDesign(design);
  await expect(design.getByTestId('design-header-version')).toHaveText('v2');
  await awaitTurnEnd(design);
  await expect(parent.getByText('Read design v2.', { exact: true })).toBeVisible({ timeout: 60_000 });
  await awaitTurnEnd(parent);
  return { app, shell, parent, design, folder, designChatId: await chatIdOf(app, design) };
}

const exportDialog = (overlay: Page): Locator => overlay.getByRole('dialog', { name: `Export ${TITLE}`, exact: true });

/** The design chat row's Actions, Export design…, then Standalone HTML. */
async function openHtmlExport(s: Setup, overlay: Page): Promise<Locator> {
  await clickRowAction(s.shell, s.designChatId, 'menu');
  await overlay.getByRole('menuitem', { name: 'Export design…', exact: true }).click();
  const dialog = exportDialog(overlay);
  await expect(dialog).toBeVisible({ timeout: 30_000 });
  await dialog.getByRole('radio', { name: 'Standalone HTML', exact: true }).click();
  await expect(dialog.getByRole('radio', { name: 'Standalone HTML', exact: true })).toBeChecked();
  return dialog;
}

/** Go, the Save dialog answering `file`, then the completion toast naming it. */
async function confirmExport(app: ElectronApplication, dialog: Locator, go: string, file: string, version: number, proposed: string): Promise<void> {
  await answerSaveDialog(app, file);
  await dialog.getByRole('button', { name: go, exact: true }).click();
  await expect(dialog).toBeHidden();
  const popup = await popupPage(app, 60_000);
  await expect(popupToasts(popup).getByText(`Exported ${TITLE} v${version} to ${path.basename(file)}`, { exact: true }).first()).toBeVisible({ timeout: 120_000 });
  expect(path.basename((await saveDialogDefaults(app)).at(-1)!)).toBe(proposed);
  await expect.poll(() => fs.existsSync(file), { timeout: 60_000 }).toBe(true);
}

const pageScript = {
  heading: 'document.getElementById("heading").textContent',
  state: 'document.documentElement.dataset.damoclesState',
  emptyShown: 'getComputedStyle(document.getElementById("empty")).display !== "none"',
  // the charset, then the policy, before any other element of the head
  cspFirst: '[...document.head.children].slice(0, 2).map((meta) => meta.getAttribute("charset") ?? `${meta.getAttribute("http-equiv")}: ${meta.getAttribute("content")}`)',
};

test('a design exports as a zip of standalone pages whose links, states and module graph work opened from disk', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const s = await setup(home, launch, stub);
    const { app } = s;
    await setContentSize(app, 1900, 1000);
    const overlay = await readyOverlay(app);

    const dialog = await openHtmlExport(s, overlay);
    await expect(dialog.getByLabel('Version', { exact: true })).toHaveValue('2');
    await expect(dialog.getByRole('checkbox', { name: S1_TITLE, exact: true })).toBeChecked();
    await expect(dialog.getByRole('checkbox', { name: S2_TITLE, exact: true })).toBeChecked();
    await expect(dialog.getByText('2 pages and an index, saved as a .zip', { exact: true })).toBeVisible();
    await dialog.getByRole('checkbox', { name: 'Include every state', exact: true }).click();
    await expect(dialog.getByText('3 pages and an index, saved as a .zip', { exact: true })).toBeVisible();
    await expectNoAxeViolations(overlay, '[role="dialog"]');
    const zip = path.join(home.root, `${SLUG}-v2-html.zip`);
    await confirmExport(app, dialog, 'Export HTML…', zip, 2, `${SLUG}-v2-html.zip`);

    const out = path.join(home.root, 'unzipped');
    const root = path.join(out, `${SLUG}-v2`);
    expect(unzipTo(zip, out)).toEqual([`${SLUG}-v2/index.html`, `${SLUG}-v2/screens/S1-contacts.empty.html`, `${SLUG}-v2/screens/S1-contacts.html`, `${SLUG}-v2/screens/S2-details.html`]);

    // S1 opened from disk: the CSP meta comes first and allows no connection, the module graph ran, the empty state's block
    // is hidden, and nothing but files was requested.
    const s1 = await openFileWindow(app, 'e2e-design-export-s1', path.join(root, 'screens', 'S1-contacts.html'));
    await expectModulesRan(s1);
    const [charset, csp] = await s1.run<[string, string]>(pageScript.cspFirst);
    expect(charset).toBe('utf-8');
    expect(csp).toMatch(/^Content-Security-Policy: .*connect-src 'none'/);
    expect(csp).toContain("script-src 'unsafe-inline' data:");
    expect(await s1.run(pageScript.heading)).toBe('Contacts v2');
    expect(await s1.run(pageScript.state)).toBe('default');
    expect(await s1.run(pageScript.emptyShown)).toBe(false);
    expect((await s1.requests()).every((url) => url.startsWith('file:'))).toBe(true);
    // Its link resolves to the exported S2 beside it; main locks every window's navigation, so the test follows the address.
    const link = fileURLToPath(await s1.run<string>('document.querySelector("a[href]").href'));
    await s1.close();
    expect(path.normalize(link)).toBe(path.join(root, 'screens', 'S2-details.html'));
    const s2 = await openFileWindow(app, 'e2e-design-export-s2', link);
    expect(await s2.run(pageScript.heading)).toBe('Details');
    await s2.close();

    // The state page shows the empty block and runs the same graph.
    const empty = await openFileWindow(app, 'e2e-design-export-empty', path.join(root, 'screens', 'S1-contacts.empty.html'));
    await expectModulesRan(empty);
    expect(await empty.run(pageScript.state)).toBe('empty');
    expect(await empty.run(pageScript.emptyShown)).toBe(true);
    await empty.close();

    // The index links to every page of the zip.
    const index = await openFileWindow(app, 'e2e-design-export-index', path.join(root, 'index.html'));
    const links = await index.run<string[]>('[...document.links].map((link) => link.href)');
    await index.close();
    const linked = links.map((link) => path.relative(root, fileURLToPath(link)).split(path.sep).join('/')).sort();
    expect(linked).toEqual(['screens/S1-contacts.empty.html', 'screens/S1-contacts.html', 'screens/S2-details.html']);
  } finally {
    await stub.close();
  }
});

test('an older version exports as HTML from its stored files after the folder changed, and one ticked screen with no states saves one page', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    const s = await setup(home, launch, stub);
    const { app, design } = s;
    await setContentSize(app, 1900, 1000);
    const overlay = await readyOverlay(app);

    // The designer changes S1 without finishing a version.
    stub.replies.push(call('write', { path: path.join(s.folder, S1), content: screen1('Contacts draft') }), { chunks: ['Drafted a new heading.'] });
    await send(design, 'Try another heading');
    await expect(design.getByText('Drafted a new heading.', { exact: true })).toBeVisible({ timeout: 60_000 });
    await awaitTurnEnd(design);

    // v1 exports from its stored files.
    let dialog = await openHtmlExport(s, overlay);
    await dialog.getByLabel('Version', { exact: true }).selectOption('1');
    await expect(dialog.getByText('Exports the screens of v1 as that version left them.', { exact: true })).toBeVisible();
    const zip = path.join(home.root, `${SLUG}-v1-html.zip`);
    await confirmExport(app, dialog, 'Export HTML…', zip, 1, `${SLUG}-v1-html.zip`);
    const out = path.join(home.root, 'v1');
    expect(unzipTo(zip, out)).toEqual([`${SLUG}-v1/index.html`, `${SLUG}-v1/screens/S1-contacts.html`, `${SLUG}-v1/screens/S2-details.html`]);
    const s1 = await openFileWindow(app, 'e2e-design-export-v1', path.join(out, `${SLUG}-v1`, 'screens', 'S1-contacts.html'));
    await expectModulesRan(s1);
    expect(await s1.run(pageScript.heading)).toBe('Contacts v1');
    await s1.close();
    expect(fs.readFileSync(path.join(s.folder, S1), 'utf8')).toBe(screen1('Contacts draft'));

    // Only S2, which declares no other state: one page, saved as the page itself.
    dialog = await openHtmlExport(s, overlay);
    await dialog.getByRole('button', { name: 'None', exact: true }).click();
    await expect(dialog.getByText('Tick at least one screen to export.', { exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Export HTML…', exact: true })).toHaveAttribute('aria-disabled', 'true');
    await dialog.getByRole('checkbox', { name: S2_TITLE, exact: true }).click();
    await expect(dialog.getByRole('checkbox', { name: 'Include every state', exact: true })).toBeDisabled();
    await expect(dialog.getByText('The ticked screens declare no other states.', { exact: true })).toBeVisible();
    await expect(dialog.getByText('1 page, saved as an HTML file', { exact: true })).toBeVisible();
    const page = path.join(home.root, `${SLUG}-v2-S2-details.html`);
    await confirmExport(app, dialog, 'Export page…', page, 2, `${SLUG}-v2-S2-details.html`);
    expect(fs.readFileSync(page, 'utf8')).toMatch(/^\ufeff?<!doctype html>/i);
    const s2 = await openFileWindow(app, 'e2e-design-export-page', page);
    await expect.poll(() => s2.run<string>(pageScript.heading)).toBe('Details');
    const [charset, csp] = await s2.run<[string, string]>(pageScript.cspFirst);
    expect(charset).toBe('utf-8');
    expect(csp).toMatch(/^Content-Security-Policy: .*connect-src 'none'/);
    await s2.close();
  } finally {
    await stub.close();
  }
});

test('a design exports as images, one PNG per screen and size as tall as the screen, a screen past 16,384 px cut and named, and one image saves as that PNG', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    seedDesignProject(home, stub);
    const { app } = await launch();
    const shell = await shellPage(app);
    // Details is taller than an image may be, so its images stop at 16,384 px
    const made = await finishedStaticDesign(app, home, stub, 'Gallery', [{
      'screens/S1-contacts.html': staticScreen('S1', 'Contacts', 2000),
      'screens/S2-details.html': staticScreen('S2', 'Details', 17_000),
    }]);
    await setContentSize(app, 1900, 1000);
    const overlay = await readyOverlay(app);
    const openImages = async (): Promise<Locator> => {
      await clickRowAction(shell, made.designChatId, 'menu');
      await overlay.getByRole('menuitem', { name: 'Export design…', exact: true }).click();
      const dialog = overlay.getByRole('dialog', { name: 'Export Gallery', exact: true });
      await expect(dialog).toBeVisible({ timeout: 30_000 });
      await dialog.getByRole('radio', { name: 'Image', exact: true }).click();
      return dialog;
    };

    let dialog = await openImages();
    await expect(dialog.getByRole('checkbox', { name: 'Desktop 1280', exact: true })).toBeChecked();
    await dialog.getByRole('checkbox', { name: 'Phone 390', exact: true }).click();
    await expect(dialog.getByText('4 images: 2 screens × 2 sizes, saved as a .zip', { exact: true })).toBeVisible();
    await expectNoAxeViolations(overlay, '[role="dialog"]');
    const zip = path.join(home.root, 'gallery-v1-png.zip');
    await answerSaveDialog(app, zip);
    await dialog.getByRole('button', { name: 'Export images…', exact: true }).click();
    const running = overlay.getByRole('dialog', { name: 'Exporting Gallery v1 as PNG', exact: true });
    await expect(running.getByText(/^Rendering \d+ of 4$/)).toBeVisible({ timeout: 60_000 });
    await expect(running).toBeHidden({ timeout: 180_000 });
    const popup = await popupPage(app, 60_000);
    await expect(popupToasts(popup).getByText('Exported Gallery v1 to gallery-v1-png.zip. 2 pages were cut at 16,384 px: Details (Phone 390), Details (Desktop 1280).', { exact: true }).first()).toBeVisible({ timeout: 60_000 });
    expect(path.basename((await saveDialogDefaults(app)).at(-1)!)).toBe('gallery-v1-png.zip');
    const entries = unzipSync(new Uint8Array(fs.readFileSync(zip)));
    const sizeOf = (png: Uint8Array): [number, number] => [Buffer.from(png).readUInt32BE(16), Buffer.from(png).readUInt32BE(20)];
    expect(Object.fromEntries(Object.entries(entries).map(([name, png]) => [name, sizeOf(png)]))).toEqual({
      'S1-contacts-390.png': [390, 2000],
      'S1-contacts-1280.png': [1280, 2000],
      'S2-details-390.png': [390, 16_384],
      'S2-details-1280.png': [1280, 16_384],
    });
    expect(fs.readdirSync(home.root).filter((name) => name.endsWith('.part'))).toEqual([]);

    // One screen at one size saves as that PNG, named by the screen and the width.
    dialog = await openImages();
    await dialog.getByRole('button', { name: 'None', exact: true }).click();
    await dialog.getByRole('checkbox', { name: 'Contacts', exact: true }).click();
    await expect(dialog.getByText('1 image, saved as a PNG', { exact: true })).toBeVisible();
    const one = path.join(home.root, 'gallery-v1-S1-contacts-1280.png');
    await answerSaveDialog(app, one);
    await dialog.getByRole('button', { name: 'Export image…', exact: true }).click();
    await expect(popupToasts(popup).getByText('Exported Gallery v1 to gallery-v1-S1-contacts-1280.png', { exact: true }).first()).toBeVisible({ timeout: 120_000 });
    expect(path.basename((await saveDialogDefaults(app)).at(-1)!)).toBe('gallery-v1-S1-contacts-1280.png');
    expect(sizeOf(new Uint8Array(fs.readFileSync(one)))).toEqual([1280, 2000]);
  } finally {
    await stub.close();
  }
});

/** A static screen titled `title`, `height` CSS px tall, headed by its title, whose print rule hides its whole body. */
const printedScreen = (id: string, title: string, height: number, states: string): string => [
  '<!doctype html>',
  `<html lang="el" data-ds-screen="${id}" data-ds-states="${states}">`,
  `<head><meta charset="utf-8"><title>${title}</title><link rel="stylesheet" href="../tokens.css">`,
  '<style>html, body, h1 { margin: 0; } @media print { body { display: none; } }</style></head>',
  `<body><main style="height: ${height}px; background: linear-gradient(var(--color-muted), var(--color-primary))">`,
  `<h1>${title}</h1>`,
  '</main></body></html>',
  '',
].join('\n');

/** The outline's titles, First to Next, each with the index of the page its destination fits. */
function outlineOf(doc: PDFDocument): { readonly title: string; readonly page: number; readonly fit: string }[] {
  const pages = doc.getPages().map((page) => page.ref);
  const items: { title: string; page: number; fit: string }[] = [];
  let ref = doc.catalog.lookup(PDFName.of('Outlines'), PDFDict).get(PDFName.of('First')) as PDFRef | undefined;
  while (ref) {
    const item = doc.context.lookup(ref, PDFDict);
    const dest = item.lookup(PDFName.of('Dest'), PDFArray);
    items.push({ title: item.lookup(PDFName.of('Title'), PDFHexString).decodeText(), page: pages.indexOf(dest.get(0) as PDFRef), fit: String(dest.get(1)) });
    ref = item.get(PDFName.of('Next')) as PDFRef | undefined;
  }
  return items;
}

/** How many fonts a page's text uses: none on a page whose body a print rule hid. */
const fontsOf = (page: PDFPage): number => page.node.Resources()?.lookupMaybe(PDFName.of('Font'), PDFDict)?.keys().length ?? 0;

test('a design exports as one PDF, a page per screen, state and size, each its screen\'s size, bookmarked in order and titled, in the screen media', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    seedDesignProject(home, stub);
    const { app } = await launch();
    const shell = await shellPage(app);
    // Λεπτομέρειες is taller than a page may be, so its pages stop at 16,384 px
    const made = await finishedStaticDesign(app, home, stub, 'Catalog', [{
      'screens/S1-contacts.html': printedScreen('S1', 'Επαφές', 2000, 'default'),
      'screens/S2-details.html': printedScreen('S2', 'Λεπτομέρειες', 17_000, 'default empty'),
    }]);
    await setContentSize(app, 1900, 1000);
    const overlay = await readyOverlay(app);
    await clickRowAction(shell, made.designChatId, 'menu');
    await overlay.getByRole('menuitem', { name: 'Export design…', exact: true }).click();
    const dialog = overlay.getByRole('dialog', { name: 'Export Catalog', exact: true });
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    await dialog.getByRole('radio', { name: 'PDF', exact: true }).click();
    await expect(dialog.getByText('2 pages: 2 screens × 1 size', { exact: true })).toBeVisible();
    await dialog.getByRole('checkbox', { name: 'Phone 390', exact: true }).click();
    await dialog.getByRole('checkbox', { name: 'Include every state', exact: true }).click();
    await expect(dialog.getByText('6 pages: (2 screens + 1 state) × 2 sizes', { exact: true })).toBeVisible();
    await expectNoAxeViolations(overlay, '[role="dialog"]');
    const file = path.join(home.root, 'catalog-v1.pdf');
    await answerSaveDialog(app, file);
    await dialog.getByRole('button', { name: 'Export PDF…', exact: true }).click();
    const running = overlay.getByRole('dialog', { name: 'Exporting Catalog v1 as PDF', exact: true });
    await expect(running.getByText(/^Rendering \d+ of 6$/)).toBeVisible({ timeout: 60_000 });
    await expect(running).toBeHidden({ timeout: 180_000 });
    const popup = await popupPage(app, 60_000);
    const cut = 'Λεπτομέρειες (Phone 390), Λεπτομέρειες (Desktop 1280), Λεπτομέρειες (empty) (Phone 390), Λεπτομέρειες (empty) (Desktop 1280)';
    await expect(popupToasts(popup).getByText(`Exported Catalog v1 to catalog-v1.pdf. 4 pages were cut at 16,384 px: ${cut}.`, { exact: true }).first()).toBeVisible({ timeout: 60_000 });
    expect(path.basename((await saveDialogDefaults(app)).at(-1)!)).toBe('catalog-v1.pdf');
    expect(fs.readdirSync(home.root).filter((name) => name.endsWith('.part'))).toEqual([]);

    const bytes = new Uint8Array(fs.readFileSync(file));
    expect(Buffer.from(bytes.subarray(0, 5)).toString('latin1')).toBe('%PDF-');
    const doc = await PDFDocument.load(bytes, { updateMetadata: false });
    const units = [['Επαφές', 390, 2000], ['Επαφές', 1280, 2000], ['Λεπτομέρειες', 390, 17_000], ['Λεπτομέρειες', 1280, 17_000], ['Λεπτομέρειες (empty)', 390, 17_000], ['Λεπτομέρειες (empty)', 1280, 17_000]] as const;
    expect(doc.getPageCount()).toBe(units.length);
    for (const [index, page] of doc.getPages().entries()) {
      const [, width, height] = units[index]!;
      const box = page.getMediaBox();
      expect(box.width, `page ${index + 1}`).toBeCloseTo(width * 0.75, 6);
      expect(box.height, `page ${index + 1}`).toBeCloseTo(Math.min(height, 16_384) * 0.75, 6);
      // the heading's text prints, so the screen's print rule, which hides the body, did not apply
      expect(fontsOf(page), `page ${index + 1}`).toBeGreaterThan(0);
    }
    expect(outlineOf(doc)).toEqual(units.map(([screen, width], page) => ({ title: `${screen} · ${width === 390 ? 'Phone' : 'Desktop'} ${width}`, page, fit: '/Fit' })));
    expect(String(doc.catalog.get(PDFName.of('PageMode')))).toBe('/UseOutlines');
    expect(doc.getTitle()).toBe('Catalog v1');
    expect(doc.catalog.lookup(PDFName.of('Lang'), PDFString).decodeText()).toBe('en');
    expect([doc.getCreator(), doc.getProducer(), doc.getAuthor()]).toEqual(['Damocles', 'Damocles', undefined]);
  } finally {
    await stub.close();
  }
});
