import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { ElectronApplication, Page } from '@playwright/test';
import { PDFDocument } from '@cantoo/pdf-lib';
import { getDocumentProxy } from 'unpdf';
import { coreLog, quitLog } from './support/app';
import { expect, test } from './support/fixtures';
import { activeTab, quickPick } from './support/editor';
import { fitViewport, JOURNEY_VIEWPORTS, seedViewport } from './support/journeys';
import { buttonsBelowMessage, inViewer, VIEWER_SCHEME, viewerPage, viewerViews } from './support/media';
import {
  CONTROL_URL,
  damagedPdf,
  decodersPdf,
  FIND_PHRASE,
  FORM_VALUE,
  formPdf,
  LEASE_MAIL_SHOWN,
  leaseAgreement,
  LINKS_WEB_URL,
  LONG_URL,
  linksPdf,
  PROTECTED_PASSWORD,
  protectedPdf,
  SCRIPT_SENTINEL,
  scriptedPdf,
  TENANT_FIELD,
  WRONG_PASSWORD,
  writePaddedPdf,
} from './support/pdf-fixtures';
import { forbiddenIn, inkIn, layerBox, PRINT_BODY, PRINT_GREEK_VALUE, PRINT_LAYERS, PRINT_PAGE_GEOMETRY, printPdf } from '../../src/desktop/viewer/__tests__/print-fixtures';
import { annotationsShown, clickInView, keyInView, linkDialog, opened, openPdf, pdfViewer, questionClosed, recordOpens, toolbarAction, untilPdf } from './support/pdf-view';
import { openProjectChat } from './support/screenshots';
import { setContentSize } from './support/settings';
import { overlayPage, popupPage, popupToasts, PRIMARY, shellPage } from './support/shell';
import { answerDialogs, answerSaveDialogs, askedDialogs, saveDialogDefaults } from './support/ui';

// A PDF opens in a PDF tab: pdf.js draws it in an isolated view from main's damocles-viewer scheme with no PDF script, and
// the shell draws the toolbar, the find bar, the password card and the states. Links in the view ask in the overlay first.
// Filled fields live only in the view until Save a copy writes them to a new file; closing or quitting asks first.

test.describe.configure({ timeout: 240_000 });

function writeFiles(project: string, files: Record<string, Buffer>): void {
  for (const [relative, bytes] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(project, relative)), { recursive: true });
    fs.writeFileSync(path.join(project, relative), bytes);
  }
}

const announcer = (shell: Page) => shell.getByTestId('pdf-viewer-announcer');

async function goToPage(shell: Page, page: number): Promise<void> {
  const field = shell.getByLabel('Page number', { exact: true });
  await field.fill(String(page));
  await field.press('Enter');
}

test('a PDF opens at page 1, fit width, and the toolbar pages, finds 3, 4 and 5 of 17, zooms and rotates; Ctrl+F, Ctrl+0 and Ctrl+P work from the view', async ({ foreground: _foreground, home, launch }) => {
  writeFiles(home.project, { 'docs/lease-agreement.pdf': await leaseAgreement() });
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openPdf(app, 'docs/lease-agreement.pdf');
  await untilPdf(app, { status: 'ready', page: 1, pages: 120, zoom: 'fit-width', rotation: 0, find: null });
  await expect(shell.getByLabel('Page number', { exact: true })).toHaveValue('1');
  await expect(shell.getByTestId('pdf-page-box')).toContainText('/ 120');

  // The view's scroll box takes the shell's scrollbar style.
  const shellScrollbar = await shell.evaluate(() => `${getComputedStyle(document.body).scrollbarWidth} / ${getComputedStyle(document.body).scrollbarColor}`);
  expect(shellScrollbar.startsWith('thin / ')).toBe(true);
  expect(await inViewer<string>(app, '(() => { const style = getComputedStyle(document.getElementById("viewerContainer")); return `${style.scrollbarWidth} / ${style.scrollbarColor}`; })()')).toBe(shellScrollbar);

  // Pages: Next, the field, and a number past the end, which keeps the page and says why.
  await shell.getByRole('button', { name: 'Next page', exact: true }).click();
  await untilPdf(app, { page: 2 });
  await goToPage(shell, 5);
  await untilPdf(app, { page: 5 });
  await goToPage(shell, 300);
  await expect(announcer(shell)).toHaveText('There is no page 300. This PDF has 120 pages.');
  await expect(shell.getByLabel('Page number', { exact: true })).toHaveValue('5');
  expect((await pdfViewer(app))?.page).toBe(5);

  // Find from page 4: the first match is 3 of 17, Enter moves on, Escape closes and clears the view's highlights.
  await goToPage(shell, 4);
  await untilPdf(app, { page: 4 });
  await toolbarAction(app, shell, 'Find');
  const findField = shell.getByLabel('Find in PDF', { exact: true });
  await expect(findField).toBeFocused();
  await findField.fill(FIND_PHRASE);
  const status = shell.getByTestId('pdf-find-status');
  await expect(status).toHaveText('3 of 17');
  await expect.poll(() => inViewer<number>(app, 'document.querySelectorAll(".textLayer .highlight").length')).toBeGreaterThan(0);
  await findField.press('Enter');
  await expect(status).toHaveText('4 of 17');
  await findField.press('Enter');
  await expect(status).toHaveText('5 of 17');
  await findField.press('Escape');
  await expect(shell.getByTestId('pdf-find-bar')).toHaveCount(0);
  await untilPdf(app, { find: null });
  await expect.poll(() => inViewer<number>(app, 'document.querySelectorAll(".textLayer .highlight").length')).toBe(0);

  // Zoom: the menu in the overlay, a step in, and Ctrl+0 back to fit width from the view.
  await shell.getByRole('button', { name: /^Zoom: Fit width, \d+%$/ }).click();
  const overlay = await overlayPage(app);
  const zoomMenu = overlay.getByRole('menu', { name: 'Zoom', exact: true });
  await expect(zoomMenu.getByRole('menuitemradio', { name: 'Fit width' })).toHaveAttribute('aria-checked', 'true');
  await zoomMenu.getByRole('menuitemradio', { name: '150%', exact: true }).click();
  await untilPdf(app, { zoom: 'percent', percent: 150 });
  await expect(shell.getByRole('button', { name: 'Zoom: 150%', exact: true })).toBeVisible();
  await shell.getByRole('button', { name: 'Zoom in', exact: true }).click();
  await untilPdf(app, { zoom: 'percent', percent: 200 });
  await keyInView(app, '0', [PRIMARY]);
  await untilPdf(app, { zoom: 'fit-width' });

  // Rotate: the view turns the pages a quarter turn clockwise.
  await toolbarAction(app, shell, 'Rotate');
  await untilPdf(app, { rotation: 90 });
  await expect.poll(() => inViewer<boolean>(app, '(() => { const page = document.querySelector(".page"); return page.offsetWidth > page.offsetHeight; })()')).toBe(true);
  await expect(announcer(shell)).toHaveText('Pages rotated 90°');

  // Ctrl+F from inside the view opens the shell's find bar with its field focused.
  await keyInView(app, 'F', [PRIMARY]);
  await expect(shell.getByLabel('Find in PDF', { exact: true })).toBeFocused();
  await shell.getByLabel('Find in PDF', { exact: true }).press('Escape');

  // Ctrl+P from inside the view is Quick Open; nothing prints.
  await inViewer(app, 'window.print = () => { window.__printed = true; }; window.__printed = false;');
  await keyInView(app, 'P', [PRIMARY]);
  await expect(quickPick(overlay)).toBeVisible();
  await overlay.keyboard.press('Escape');
  await expect(quickPick(overlay)).toHaveCount(0);
  expect(await inViewer(app, 'window.__printed')).toBe(false);
});

test('in the narrowest window at the largest text size, More actions holds Rotate, Find, Print… and Save a copy, and a change on disk wraps Reload below its message', async ({ home, launch }) => {
  writeFiles(home.project, { 'docs/lease-agreement.pdf': await leaseAgreement() });
  const narrow = JOURNEY_VIEWPORTS[1]!;
  seedViewport(home, narrow);
  const { app } = await launch();
  await fitViewport(app, narrow);
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openPdf(app, 'docs/lease-agreement.pdf');
  await untilPdf(app, { status: 'ready' });
  for (const name of ['Rotate', 'Find', 'Print…', 'Save a copy…']) await expect(shell.getByRole('button', { name, exact: true })).toBeHidden();
  await shell.getByRole('button', { name: 'More actions', exact: true }).click();
  const overlay = await overlayPage(app);
  const menu = overlay.getByRole('menu', { name: 'More actions', exact: true });
  await expect(menu.getByRole('menuitem')).toHaveCount(4);
  for (const name of ['Rotate', 'Find', 'Print…', 'Save a copy…']) await expect(menu.getByRole('menuitem', { name })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Print…' })).not.toHaveAttribute('aria-disabled', 'true');
  await menu.getByRole('menuitem', { name: 'Rotate' }).click();
  await untilPdf(app, { rotation: 90 });

  fs.writeFileSync(path.join(home.project, 'docs', 'lease-agreement.pdf'), await formPdf());
  // the narrow pane wraps Reload below the message rather than squeezing the message to a word per line
  await expect.poll(() => buttonsBelowMessage(shell.getByTestId('pdf-viewer-changed'))).toBe(true);
  await shell.getByRole('button', { name: 'Reload', exact: true }).click();
  await untilPdf(app, { status: 'ready', pages: 1, disk: 'current' });
});

test('a protected PDF asks in the shell: a wrong password shows wrong-password with the field empty, the right one opens it, and neither is kept anywhere', async ({ home, launch }) => {
  writeFiles(home.project, { 'docs/protected.pdf': protectedPdf() });
  const desktop = await launch();
  const { app } = desktop;
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openPdf(app, 'docs/protected.pdf');
  await untilPdf(app, { status: 'password' });
  await expect(shell.getByText('protected.pdf is protected with a password.', { exact: true })).toBeVisible();
  const field = shell.getByLabel('Password', { exact: true });
  await expect(field).toHaveAttribute('type', 'password');
  await expect(field).toBeFocused();

  await field.fill(WRONG_PASSWORD);
  await shell.getByRole('button', { name: 'Open', exact: true }).click();
  await untilPdf(app, { status: 'wrong-password' });
  await expect(shell.getByText('That password is not correct.', { exact: true })).toBeVisible();
  await expect(field).toHaveValue('');

  await field.fill(PROTECTED_PASSWORD);
  await field.press('Enter');
  await untilPdf(app, { status: 'ready', page: 1, pages: 1 });
  await expect(shell.getByTestId('pdf-password-card')).toHaveCount(0);
  const dom = await shell.content();
  for (const password of [PROTECTED_PASSWORD, WRONG_PASSWORD]) expect(dom).not.toContain(password);

  await desktop.close();
  const logs = `${quitLog(home)}\n${coreLog(home)}`;
  const files = [home.userData, home.home].flatMap((root) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)));
  for (const password of [PROTECTED_PASSWORD, WRONG_PASSWORD]) {
    expect(logs).not.toContain(password);
    for (const needle of [Buffer.from(password, 'utf8'), Buffer.from(password, 'utf16le')]) {
      for (const file of files) expect(fs.readFileSync(file).includes(needle), file).toBe(false);
    }
  }
});

async function dialogShows(overlay: Page, address: string): Promise<void> {
  await expect(linkDialog(overlay, 'links.pdf')).toBeVisible();
  await expect(overlay.getByTestId('overlay-message-address')).toHaveText(address, { useInnerText: true });
}

test('links ask first: a web link clicked or reached by Tab and Enter, and a mail link without attach, open only after Open; file:, javascript: and a call with no click do nothing; a page link scrolls', async ({ foreground: _foreground, home, launch }) => {
  writeFiles(home.project, { 'docs/links.pdf': await linksPdf() });
  const desktop = await launch();
  const { app } = desktop;
  await recordOpens(app);
  await openProjectChat(app, home.project);
  await openPdf(app, 'docs/links.pdf');
  await untilPdf(app, { status: 'ready' });
  await annotationsShown(app, 1);
  const overlay = await overlayPage(app);

  // A call with no click or key main saw: nothing asks and nothing opens (the log names the scheme only, read after quit).
  await inViewer(app, 'damoclesViewer.openLink("https://example.com/no-gesture")', true);
  // file: and javascript: addresses: pdf.js gives them no link, and a click on their area asks nothing.
  for (const index of [2, 3]) await clickInView(app, `.page[data-page-number="1"] .annotationLayer section.linkAnnotation:nth-of-type(${index + 1})`);

  // A web link clicked: the whole address shows; Cancel and Escape open nothing; Open opens exactly it.
  const terms = '.annotationLayer a[aria-label="Terms"]';
  await clickInView(app, terms);
  await dialogShows(overlay, LINKS_WEB_URL);
  await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
  await questionClosed(app, overlay);
  await clickInView(app, terms);
  await dialogShows(overlay, LINKS_WEB_URL);
  await overlay.keyboard.press('Escape');
  await questionClosed(app, overlay);
  // Cancel is the question's first focus, so Enter on a fresh question opens nothing.
  await clickInView(app, terms);
  await dialogShows(overlay, LINKS_WEB_URL);
  await expect(overlay.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await overlay.keyboard.press('Enter');
  await questionClosed(app, overlay);
  expect(await opened(app)).toEqual([]);
  await clickInView(app, terms);
  await dialogShows(overlay, LINKS_WEB_URL);
  await overlay.getByRole('button', { name: 'Open', exact: true }).click();
  await expect.poll(() => opened(app)).toEqual([LINKS_WEB_URL]);
  await questionClosed(app, overlay);

  // The same link reached with Tab and activated with Enter.
  // From the pages, Tab stops on page 1's text layer (pdf.js makes it focusable), then on its first link.
  await inViewer(app, 'document.getElementById("viewerContainer").focus()');
  await keyInView(app, 'Tab');
  await expect.poll(() => inViewer<boolean>(app, 'document.activeElement?.classList.contains("textLayer") === true')).toBe(true);
  await keyInView(app, 'Tab');
  await expect.poll(() => inViewer<string | null>(app, 'document.activeElement?.getAttribute("aria-label") ?? null')).toBe('Terms');
  await keyInView(app, 'Enter');
  await dialogShows(overlay, LINKS_WEB_URL);
  await overlay.getByRole('button', { name: 'Open', exact: true }).click();
  await expect.poll(() => opened(app)).toEqual([LINKS_WEB_URL, LINKS_WEB_URL]);
  await questionClosed(app, overlay);

  // A mail link with attach= and an unknown field asks with an address holding neither, and opens that address.
  await clickInView(app, '.annotationLayer a[aria-label="Email"]');
  await dialogShows(overlay, LEASE_MAIL_SHOWN);
  await overlay.getByRole('button', { name: 'Open', exact: true }).click();
  await expect.poll(() => opened(app)).toEqual([LINKS_WEB_URL, LINKS_WEB_URL, LEASE_MAIL_SHOWN]);
  await questionClosed(app, overlay);

  // A link to a page of the PDF scrolls there and asks nothing.
  await clickInView(app, '.annotationLayer a[aria-label="Go to page 3"]');
  await untilPdf(app, { page: 3 });
  await questionClosed(app, overlay);
  expect(await opened(app)).toEqual([LINKS_WEB_URL, LINKS_WEB_URL, LEASE_MAIL_SHOWN]);

  // The longest address shows whole in a 900 × 600 window, scrolling between the title and the buttons, which stay in view.
  // pdf.js fits each size the view passes through as the window shrinks, hiding a page's links while it draws the page again;
  // the click waits until the view has the stage's final size and page 1 is drawn fitting it.
  await setContentSize(app, 900, 600);
  const shell = await shellPage(app);
  await expect.poll(async () => {
    const stage = await shell.getByTestId('pdf-viewer-stage').evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.right) - Math.round(rect.left), height: Math.round(rect.bottom) - Math.round(rect.top) };
    });
    const view = (await viewerViews(app)).find((each) => each.visible)?.bounds;
    if (view?.width !== stage.width || view.height !== stage.height || view.x !== stage.x || view.y !== stage.y) return false;
    return inViewer<boolean>(app, `(() => {
      const container = document.getElementById('viewerContainer');
      const page = document.querySelector('.page[data-page-number="1"]');
      return window.innerWidth === ${view.width} && page.offsetWidth <= container.clientWidth && page.offsetWidth > container.clientWidth - 48
        && page.dataset.loaded === 'true' && page.querySelector('.annotationLayer:not([hidden])') !== null;
    })()`);
  }, { timeout: 30_000 }).toBe(true);
  await inViewer(app, 'document.getElementById("viewerContainer").scrollTop = 0');
  await clickInView(app, '.annotationLayer a[aria-label="Long address"]');
  await dialogShows(overlay, LONG_URL);
  expect(await overlay.getByTestId('overlay-message-address').evaluate((element) => element.textContent)).toBe(LONG_URL);
  const viewport = await overlay.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
  for (const name of ['Cancel', 'Open']) {
    const box = await overlay.getByRole('button', { name, exact: true }).boundingBox();
    expect(box !== null && box.y >= 0 && box.y + box.height <= viewport.height && box.x >= 0 && box.x + box.width <= viewport.width, name).toBe(true);
  }
  await expect(linkDialog(overlay, 'links.pdf').getByRole('heading')).toBeInViewport();
  await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
  await questionClosed(app, overlay);
  expect(await opened(app)).toEqual([LINKS_WEB_URL, LINKS_WEB_URL, LEASE_MAIL_SHOWN]);

  await desktop.close();
  const log = quitLog(home);
  expect(log).toContain('a https: link with no click or key main saw in the view');
  expect(log).not.toContain('no-gesture');
  expect(log).not.toContain('win.ini');
});

test('a PDF whose /OpenAction, names, page, link and field run JavaScript leaves no trace, while a plain link\'s click is seen', async ({ home, launch }) => {
  writeFiles(home.project, { 'docs/scripted.pdf': await scriptedPdf() });
  const desktop = await launch();
  const { app } = desktop;
  await recordOpens(app);
  // Every console line of every viewer view, from its creation.
  await app.evaluate(({ app: electronApp }, scheme) => {
    const g = globalThis as unknown as { __e2eViewerConsole: string[] };
    g.__e2eViewerConsole = [];
    electronApp.on('web-contents-created', (_event, contents) => {
      contents.on('console-message', (event) => {
        if (contents.getURL().startsWith(scheme)) g.__e2eViewerConsole.push(event.message);
      });
    });
  }, VIEWER_SCHEME);
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openPdf(app, 'docs/scripted.pdf');
  await untilPdf(app, { status: 'ready', page: 1, pages: 3 });
  await annotationsShown(app, 1);

  // A real click on the JavaScript link, so a script calling openLink would pass the gesture check; once the view has handled
  // the click, the page is still 1, so no script moved it (the moves below are the test's own).
  await inViewer(app, 'window.__e2eClicks = 0; document.addEventListener("click", () => { window.__e2eClicks += 1; });');
  await clickInView(app, '.page[data-page-number="1"] .annotationLayer section.linkAnnotation:not(:has(a))');
  await expect.poll(() => inViewer<number>(app, 'window.__e2eClicks')).toBe(1);
  expect((await pdfViewer(app))?.page).toBe(1);
  await goToPage(shell, 2);
  await untilPdf(app, { page: 2 });
  await goToPage(shell, 1);
  await untilPdf(app, { page: 1 });
  const overlay = await overlayPage(app);
  await expect(overlay.getByRole('alertdialog')).toHaveCount(0);
  expect(await opened(app)).toEqual([]);

  const view = await inViewer<{ text: string; values: string[]; resources: string[] }>(app, `({
    text: document.body.innerText + document.body.outerHTML,
    values: [...document.querySelectorAll('.annotationLayer input, .annotationLayer textarea')].map((field) => field.value),
    resources: performance.getEntriesByType('resource').map((entry) => entry.name),
  })`);
  expect(view.text).not.toContain(SCRIPT_SENTINEL);
  // The field's /AA scripts never ran: it holds the value the file gives it.
  expect(view.values).toEqual(['original']);
  expect((await pdfViewer(app))?.filled).toBe(false);
  for (const resource of view.resources) {
    expect(new URL(resource).protocol).toBe(VIEWER_SCHEME);
    expect(resource).not.toMatch(/sandbox|scripting|quickjs/i);
  }
  const consoleLines = await app.evaluate(() => (globalThis as unknown as { __e2eViewerConsole: string[] }).__e2eViewerConsole);
  expect(JSON.stringify(consoleLines)).not.toContain(SCRIPT_SENTINEL);

  // The positive control: a plain link, clicked the same way, does ask, and Cancel opens nothing.
  await clickInView(app, '.annotationLayer a[aria-label="Control link"]');
  await expect(linkDialog(overlay, 'scripted.pdf')).toBeVisible();
  await expect(overlay.getByTestId('overlay-message-address')).toHaveText(CONTROL_URL);
  await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(overlay.getByRole('alertdialog')).toHaveCount(0);
  expect(await opened(app)).toEqual([]);

  await desktop.close();
  const log = quitLog(home);
  expect(log).not.toContain(SCRIPT_SENTINEL);
  expect(log).not.toContain('[file-viewer] refused a link');
  expect(log).not.toContain('from a PDF');
});

test('pdf.js\'s worker reads its WebAssembly decoders, the CMYK profile and a cMap from the view\'s own origin: the page draws with no fetch warning', async ({ home, launch }) => {
  writeFiles(home.project, { 'docs/decoders.pdf': await decodersPdf() });
  const { app } = await launch();
  // Every console line of every viewer view and its workers, from its creation; pdf.js warns there when a fetch fails.
  await app.evaluate(({ app: electronApp }, scheme) => {
    const g = globalThis as unknown as { __e2eViewerConsole: string[] };
    g.__e2eViewerConsole = [];
    electronApp.on('web-contents-created', (_event, contents) => {
      contents.on('console-message', (event) => {
        if (contents.getURL().startsWith(scheme)) g.__e2eViewerConsole.push(event.message);
      });
    });
  }, VIEWER_SCHEME);
  await openProjectChat(app, home.project);
  await openPdf(app, 'docs/decoders.pdf');
  await untilPdf(app, { status: 'ready', pages: 1 });
  // Drawing the page waits on every file the worker reads for it: the CMap and both decoders.
  await expect.poll(() => inViewer<boolean>(app, 'document.querySelector(\'.page[data-page-number="1"]\').dataset.loaded === "true"'), { timeout: 30_000 }).toBe(true);
  const consoleLines = (): Promise<string[]> => app.evaluate(() => (globalThis as unknown as { __e2eViewerConsole: string[] }).__e2eViewerConsole);
  // The capture works: pdf.js warns that the fixture's font is not on this computer. Console events reach main after the
  // page drew, so the line is waited for; a fetch warning comes before the page draws, which waits on every fetch.
  await expect.poll(async () => (await consoleLines()).some((line) => line.includes('MS-Mincho')), { timeout: 10_000 }).toBe(true);
  const lines = await consoleLines();
  expect(lines.filter((line) => /fake worker|CMap|wasm|WebAssembly|ICC|fetch|404|Unable to|JBig2/i.test(line))).toEqual([]);
  // The G4 image, decoded by jbig2.wasm, is drawn black at its place: the middle of (72, 500)-(272, 700) on the 612 × 792 page.
  // pdf.js may swap the page's canvas when it draws again, so the pixel is read once a drawn canvas is there.
  await expect.poll(() => inViewer<Array<string | number> | null>(app, `(() => {
    const canvas = document.querySelector('.page[data-page-number="1"] canvas');
    if (!canvas || canvas.width === 0) return null;
    const x = Math.round(canvas.width * 172 / 612);
    const y = Math.round(canvas.height * (792 - 600) / 792);
    return [...canvas.getContext('2d').getImageData(x, y, 1, 1).data].slice(0, 3).map((channel) => (channel < 64 ? 'dark' : channel));
  })()`), { timeout: 30_000 }).toEqual(['dark', 'dark', 'dark']);
});

test('a damaged PDF says it can\'t be opened; a form\'s field shows its value; a change on disk shows the strip and Reload; a delete shows its strip', async ({ home, launch }) => {
  writeFiles(home.project, { 'docs/damaged.pdf': damagedPdf(), 'docs/form.pdf': await formPdf() });
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);

  await openPdf(app, 'docs/damaged.pdf');
  await untilPdf(app, { status: 'damaged' });
  await expect(shell.getByText('This PDF can\'t be opened', { exact: true })).toBeVisible();
  await expect(shell.getByText('It is damaged or is not a PDF: pdf.js found an invalid file structure.', { exact: true })).toBeVisible();
  await expect(shell.getByTestId('pdf-viewer-reveal')).toBeVisible();

  await openPdf(app, 'docs/form.pdf');
  await untilPdf(app, { status: 'ready', pages: 1 });
  await annotationsShown(app, 1);
  await expect((await viewerPage(app)).getByLabel(TENANT_FIELD, { exact: true })).toHaveValue(FORM_VALUE);

  fs.writeFileSync(path.join(home.project, 'docs', 'form.pdf'), await leaseAgreement());
  await expect(shell.getByText('form.pdf changed on disk.', { exact: true })).toBeVisible();
  await shell.getByRole('button', { name: 'Reload', exact: true }).click();
  await untilPdf(app, { status: 'ready', pages: 120, disk: 'current' });
  await expect(shell.getByTestId('pdf-viewer-changed')).toHaveCount(0);

  fs.rmSync(path.join(home.project, 'docs', 'form.pdf'));
  await expect(shell.getByText('form.pdf was deleted from disk.', { exact: true })).toBeVisible();
  await expect(shell.getByText('It stays open here until you close the tab.', { exact: true })).toBeVisible();
});

const NEW_TENANT = 'Eleni Georgiou';
const FILLED_STRIP = 'Filled fields are kept only in a copy.';
// 200 MiB, more than main's reads ever hold at once
const LARGE_BYTES = 200 * 1024 * 1024;

/** Types `value` into the first page's "Tenant name" field in the view, as a user does, and waits until main marks the tab. */
async function fillTenant(app: ElectronApplication, value: string): Promise<void> {
  await annotationsShown(app, 1);
  await (await viewerPage(app)).getByLabel(TENANT_FIELD, { exact: true }).fill(value);
  await untilPdf(app, { filled: true });
}

async function sha256(file: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

/**
 * Waits until main has the overlay's answer to the dialog `testId`: the overlay sends it once the dialog's exit ends, and one
 * page's IPC is ordered, so main has handled it once it answers a later request. A quit made before that joins the one asking.
 */
async function answerReached(overlay: Page, testId: string): Promise<void> {
  await expect(overlay.getByTestId(testId)).toHaveCount(0);
  await overlay.evaluate(() => window.damoclesOverlay!.getState());
}

const copyEnded = (app: ElectronApplication) => expect.poll(async () => (await pdfViewer(app))?.copy, { timeout: 60_000 }).toBeUndefined();
const tabNamed = (shell: Page, name: string) => shell.getByTestId('editor-tab').filter({ hasText: name });
const closeQuestion = (overlay: Page, name: string) => overlay.getByRole('alertdialog', { name: new RegExp(`Do you want to save a copy of ${name.replace('.', '\\.')} with the filled fields\\?$`) });

test('a filled field shows the strip and the dirty dot; Save a Copy… writes "form (filled).pdf" holding the value while the original never changes, clears both, and the toast\'s Open opens the copy', async ({ home, launch }) => {
  const original = await formPdf();
  writeFiles(home.project, { 'docs/form.pdf': original });
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openPdf(app, 'docs/form.pdf');
  await untilPdf(app, { status: 'ready', filled: false });
  await fillTenant(app, NEW_TENANT);
  await expect(shell.getByText(FILLED_STRIP, { exact: true })).toBeVisible();
  await expect(tabNamed(shell, 'form.pdf')).toHaveAttribute('data-dirty', 'true');

  const copy = path.join(home.project, 'docs', 'form (filled).pdf');
  await answerSaveDialogs(app, [copy]);
  await shell.getByRole('button', { name: 'Save a Copy…', exact: true }).click();
  await untilPdf(app, { filled: false });
  await copyEnded(app);
  await expect(shell.getByText(FILLED_STRIP, { exact: true })).toBeHidden();
  await expect(tabNamed(shell, 'form.pdf')).not.toHaveAttribute('data-dirty');
  expect(await saveDialogDefaults(app)).toEqual([copy]);
  expect((await PDFDocument.load(fs.readFileSync(copy))).getForm().getTextField(TENANT_FIELD).getText()).toBe(NEW_TENANT);
  expect(fs.readFileSync(path.join(home.project, 'docs', 'form.pdf')).equals(original)).toBe(true);
  expect(fs.readdirSync(path.join(home.project, 'docs')).sort()).toEqual(['form (filled).pdf', 'form.pdf']);

  const popup = await popupPage(app, 30_000);
  const toast = popupToasts(popup).filter({ hasText: 'Saved a copy of form.pdf' });
  await expect(toast).toContainText(copy);
  await expect(toast.getByRole('button', { name: 'Show in Folder', exact: true })).toBeVisible();
  await toast.getByRole('button', { name: 'Open', exact: true }).click();
  await expect.poll(async () => (await activeTab(app))?.relativePath).toBe('docs/form (filled).pdf');
  await untilPdf(app, { status: 'ready', filled: false });
  await annotationsShown(app, 1);
  await expect((await viewerPage(app)).getByLabel(TENANT_FIELD, { exact: true })).toHaveValue(NEW_TENANT);
});

test('a copy can\'t replace the PDF it was made from: naming the PDF itself, in any case, asks for another name, Choose Another Name opens the Save dialog again, and the fields stay filled until then', async ({ home, launch }) => {
  const original = await formPdf();
  writeFiles(home.project, { 'docs/form.pdf': original });
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openPdf(app, 'docs/form.pdf');
  await untilPdf(app, { status: 'ready' });
  await fillTenant(app, NEW_TENANT);

  const docs = path.join(home.project, 'docs');
  // Windows and macOS name the same file in any case.
  const own = path.join(docs, process.platform === 'linux' ? 'form.pdf' : 'FORM.pdf');
  const another = path.join(docs, 'form signed.pdf');
  await answerSaveDialogs(app, [own, another]);
  await answerDialogs(app, { 'A copy can\'t replace the PDF it was made from.': 'Choose Another Name' });
  await shell.getByRole('button', { name: 'Save a Copy…', exact: true }).click();
  await untilPdf(app, { filled: false });
  await copyEnded(app);
  expect(await saveDialogDefaults(app)).toHaveLength(2);
  const refused = (await askedDialogs(app)).filter((asked) => asked.message === 'A copy can\'t replace the PDF it was made from.');
  expect(refused).toEqual([expect.objectContaining({ surface: 'overlay', detail: 'Choose another name.', buttons: ['Choose Another Name'], severity: 'warning', answered: 'Choose Another Name' })]);
  expect(fs.readFileSync(path.join(docs, 'form.pdf')).equals(original)).toBe(true);
  expect((await PDFDocument.load(fs.readFileSync(another))).getForm().getTextField(TENANT_FIELD).getText()).toBe(NEW_TENANT);
  expect(fs.readdirSync(docs).sort()).toEqual(['form signed.pdf', 'form.pdf']);
});

test('closing a filled tab asks Save a Copy…, Don\'t Save or Cancel: Escape keeps the tab filled, and Don\'t Save closes it', async ({ home, launch }) => {
  writeFiles(home.project, { 'docs/form.pdf': await formPdf() });
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openPdf(app, 'docs/form.pdf');
  await untilPdf(app, { status: 'ready' });
  await fillTenant(app, NEW_TENANT);
  const overlay = await overlayPage(app);
  const question = closeQuestion(overlay, 'form.pdf');
  const tab = tabNamed(shell, 'form.pdf');

  await tab.getByTestId('editor-tab-close').click();
  await expect(question).toBeVisible();
  await expect(question).toContainText('The original file never changes. The filled fields are lost if you don\'t save a copy.');
  expect((await question.getByRole('button').allTextContents()).map((label) => label.trim())).toEqual(['Cancel', 'Save a Copy…', 'Don\'t Save']);
  await expect(question.getByRole('button', { name: 'Save a Copy…', exact: true })).toBeFocused();
  await overlay.keyboard.press('Escape');
  await answerReached(overlay, 'overlay-message');
  await expect(tab).toHaveCount(1);
  await untilPdf(app, { filled: true });
  await expect((await viewerPage(app)).getByLabel(TENANT_FIELD, { exact: true })).toHaveValue(NEW_TENANT);

  await tab.getByTestId('editor-tab-close').click();
  await question.getByRole('button', { name: 'Don\'t Save', exact: true }).click();
  await expect(tab).toHaveCount(0);
  expect(fs.readdirSync(path.join(home.project, 'docs'))).toEqual(['form.pdf']);
});

test('a 200 MB PDF with nothing filled copies byte for byte as "large copy.pdf" while main never holds it whole', async ({ home, launch }) => {
  const docs = path.join(home.project, 'docs');
  fs.mkdirSync(docs, { recursive: true });
  const source = path.join(docs, 'large.pdf');
  await writePaddedPdf(source, LARGE_BYTES);
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openPdf(app, 'docs/large.pdf');
  await untilPdf(app, { status: 'ready', pages: 1, filled: false });

  // The most memory main's array buffers hold at any sample while the copy runs.
  await app.evaluate(() => {
    const g = globalThis as unknown as { __e2ePeak: number; __e2eSampler: ReturnType<typeof setInterval> };
    g.__e2ePeak = process.memoryUsage().arrayBuffers;
    g.__e2eSampler = setInterval(() => { g.__e2ePeak = Math.max(g.__e2ePeak, process.memoryUsage().arrayBuffers); }, 10);
  });
  const copy = path.join(docs, 'large copy.pdf');
  await answerSaveDialogs(app, [copy]);
  await toolbarAction(app, shell, 'Save a copy…');
  const popup = await popupPage(app, 60_000);
  await expect(popupToasts(popup).filter({ hasText: 'Saved a copy of large.pdf' })).toBeVisible({ timeout: 120_000 });
  const peak = await app.evaluate(() => {
    const g = globalThis as unknown as { __e2ePeak: number; __e2eSampler: ReturnType<typeof setInterval> };
    clearInterval(g.__e2eSampler);
    return g.__e2ePeak;
  });
  expect(await saveDialogDefaults(app)).toEqual([copy]);
  expect(fs.statSync(copy).size).toBe(LARGE_BYTES);
  expect(await sha256(copy)).toBe(await sha256(source));
  expect(peak).toBeLessThan(LARGE_BYTES / 2);
  expect(fs.readdirSync(docs).sort()).toEqual(['large copy.pdf', 'large.pdf']);
});

test('quitting with a filled PDF asks once even with "Reopen where I left off" on, listing it in its folder; Cancel keeps the app open with the field filled', async ({ home, launch }) => {
  writeFiles(home.project, { 'docs/form.pdf': await formPdf() });
  const { app, close } = await launch();
  await openProjectChat(app, home.project);
  await openPdf(app, 'docs/form.pdf');
  await untilPdf(app, { status: 'ready' });
  await fillTenant(app, NEW_TENANT);
  const overlay = await overlayPage(app);
  const question = overlay.getByRole('alertdialog', { name: /Save a copy of 1 PDF with filled fields\?$/ });

  await app.evaluate(({ app: electronApp }) => electronApp.quit());
  await expect(question).toBeVisible();
  await expect(overlay.getByRole('alertdialog')).toHaveCount(1);
  await expect(question).toContainText('The original never changes. Filled fields are lost if you don\'t save a copy.');
  const row = question.getByRole('list', { name: 'PDFs with filled fields' }).getByRole('listitem');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('form.pdf');
  await expect(row).toContainText(`in ${path.join(home.project, 'docs')}`);
  expect((await question.getByRole('button').allTextContents()).map((label) => label.trim())).toEqual(['Cancel', 'Don\'t Save', 'Save a Copy…']);
  await expect(question.getByRole('button', { name: 'Save a Copy…', exact: true })).toBeFocused();
  await question.getByRole('button', { name: 'Cancel', exact: true }).click();
  await answerReached(overlay, 'quit-pdfs');
  await untilPdf(app, { status: 'ready', filled: true });
  await expect((await viewerPage(app)).getByLabel(TENANT_FIELD, { exact: true })).toHaveValue(NEW_TENANT);

  // The next quit asks again, and Don't Save quits.
  await app.evaluate(({ app: electronApp }) => electronApp.quit());
  await expect(question).toBeVisible();
  await question.getByRole('button', { name: 'Don\'t Save', exact: true }).click();
  await close();
});

test('an update\'s restart with a filled PDF asks first, and Cancel cancels the quit the install waits on, keeping the app open', async ({ home, launch }) => {
  writeFiles(home.project, { 'docs/form.pdf': await formPdf() });
  const { app, close } = await launch({ env: { DAMOCLES_E2E_HOOKS: '1' } });
  await openProjectChat(app, home.project);
  await openPdf(app, 'docs/form.pdf');
  await untilPdf(app, { status: 'ready' });
  await fillTenant(app, NEW_TENANT);
  const overlay = await overlayPage(app);
  const question = overlay.getByRole('alertdialog', { name: /Save a copy of 1 PDF with filled fields\?$/ });

  // The quit an update's Restart runs before the installer, which installs only when it was not cancelled.
  await app.evaluate(() => {
    const g = globalThis as unknown as { __damoclesE2e: { updateQuit(): Promise<boolean> }; __e2eUpdateQuit: Promise<boolean> };
    g.__e2eUpdateQuit = g.__damoclesE2e.updateQuit();
  });
  await expect(question).toBeVisible();
  await question.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(await app.evaluate(() => (globalThis as unknown as { __e2eUpdateQuit: Promise<boolean> }).__e2eUpdateQuit)).toBe(true);
  await expect(question).toBeHidden();
  await untilPdf(app, { status: 'ready', filled: true });

  await answerDialogs(app, { 'with filled fields?': 'Don\'t Save' });
  await close();
});

test('a filled PDF deleted on disk still saves a copy holding the value, from the original main kept once a field was filled', async ({ home, launch }) => {
  writeFiles(home.project, { 'docs/form.pdf': await formPdf() });
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openPdf(app, 'docs/form.pdf');
  await untilPdf(app, { status: 'ready' });
  await fillTenant(app, NEW_TENANT);
  await untilPdf(app, { original: 'kept' });

  const docs = path.join(home.project, 'docs');
  fs.rmSync(path.join(docs, 'form.pdf'));
  await expect(shell.getByText('form.pdf was deleted from disk.', { exact: true })).toBeVisible();
  const copy = path.join(docs, 'form (filled).pdf');
  await answerSaveDialogs(app, [copy]);
  await shell.getByTestId('pdf-viewer-deleted-save').click();
  await untilPdf(app, { filled: false });
  await copyEnded(app);
  expect((await PDFDocument.load(fs.readFileSync(copy))).getForm().getTextField(TENANT_FIELD).getText()).toBe(NEW_TENANT);
  expect(fs.readdirSync(docs)).toEqual(['form (filled).pdf']);
});

/** Each page's shown box (its CropBox within its MediaBox, as pdf.js reads it), its turn and its text, by unpdf's pdf.js. */
async function pagesOf(bytes: Uint8Array): Promise<Array<{ view: number[]; rotate: number; text: string }>> {
  const pdf = await getDocumentProxy(bytes.slice());
  const pages = [];
  for (let number = 1; number <= pdf.numPages; number += 1) {
    const page = await pdf.getPage(number);
    const content = await page.getTextContent();
    pages.push({ view: [...page.view], rotate: page.rotate, text: content.items.map((item) => ('str' in item ? item.str : '')).join(' ') });
  }
  return pages;
}

test('Print sends the print host a clean copy: the Greek value typed, every page with its size and turn, the print-off layer gone, and nothing but drawn pages; the fields stay unsaved', async ({ home, launch }) => {
  const source = await printPdf();
  writeFiles(home.project, { 'docs/print.pdf': Buffer.from(source) });
  const printed = path.join(home.root, 'printed.pdf');
  const { app } = await launch({ env: { DAMOCLES_E2E_HOOKS: '1', DAMOCLES_E2E_PRINT_TO: printed } });
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openPdf(app, 'docs/print.pdf');
  await untilPdf(app, { status: 'ready', pages: 2, printPermission: 'allowed' });
  await fillTenant(app, PRINT_GREEK_VALUE);

  await toolbarAction(app, shell, 'Print…');
  await expect.poll(() => fs.existsSync(printed), { timeout: 60_000 }).toBe(true);
  await expect.poll(async () => (await pdfViewer(app))?.print, { timeout: 60_000 }).toBeUndefined();
  // a print copy is no copy the user keeps
  await untilPdf(app, { filled: true });
  await answerDialogs(app, { 'with filled fields?': 'Don\'t Save' });

  const copy = new Uint8Array(fs.readFileSync(printed));
  expect(await forbiddenIn(copy)).toEqual([]);
  const [shown, wanted] = [await pagesOf(copy), await pagesOf(source)];
  expect(shown.map(({ view, rotate }) => ({ view, rotate }))).toEqual(wanted.map(({ view, rotate }) => ({ view, rotate })));
  expect(shown.map(({ rotate }) => rotate)).toEqual(PRINT_PAGE_GEOMETRY.map(({ rotate }) => rotate));
  const text = shown.map((page) => page.text).join('\n');
  expect(text).toContain(PRINT_GREEK_VALUE);
  for (const body of PRINT_BODY) expect(text).toContain(body);
  // the print-off layer paints nothing on paper, though the source shows it on screen; its text stays, invisible
  const draft = PRINT_LAYERS[0]!;
  expect(await inkIn(source, 2, layerBox(draft))).toBeGreaterThan(0);
  expect(await inkIn(copy, 2, layerBox(draft))).toBe(0);
  for (const layer of PRINT_LAYERS) expect((await inkIn(copy, 2, layerBox(layer))) > 0, layer.text).toBe(layer.prints);
});
