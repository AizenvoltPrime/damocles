import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { activeChat, expect, test } from './support/fixtures';
import { readUserSettings, REPO_ROOT, writeUserSettings } from './support/hermetic';
import { addProject, chatInput, type TrustLabels } from './support/ui';
import { SHELL_URL, shellPage, shellState } from './support/shell';
import { menuLabels, projectRow, readyShell } from './support/shell-ui';
import { chooseSegment, closeSettingsModal, openSettingsModal, settingsRow } from './support/settings';

const nlsEl = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.nls.el.json'), 'utf8')) as Record<string, string>;
const l10nEl = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'l10n', 'bundle.l10n.el.json'), 'utf8')) as Record<string, string>;
const GREEK_PLACEHOLDER = 'Ρωτήστε τον Damocles οτιδήποτε…';
// Main asks the trust question in the app's language; the prompt is its message up to the folder.
const GREEK_TRUST: TrustLabels = {
  prompt: l10nEl['Do you trust the authors of the files in {0}?']!.split('{0}')[0]!.trimEnd(),
  trust: l10nEl['Trust Folder']!,
  dontTrust: l10nEl["Don't Trust"]!,
};

// Geist has no Greek glyphs; theme.ts puts Inter's greek subsets behind it, so rendered Greek loads an Inter face.
async function interInUse(page: Page): Promise<boolean> {
  return page.evaluate(async () => {
    await document.fonts.ready;
    return [...document.fonts].some((face) => face.family.replace(/"/g, '') === 'Inter Variable' && face.status === 'loaded');
  });
}

async function menuLabel(app: ElectronApplication, id: string): Promise<string | undefined> {
  return (await menuLabels(app)).find((item) => item.id === id)?.label;
}

async function expectGreek(app: ElectronApplication, tab: Page): Promise<void> {
  await expect(tab.getByPlaceholder(GREEK_PLACEHOLDER)).toBeVisible();
  const shell = await shellPage(app);
  await expect(shell.getByRole('navigation', { name: 'Πλευρική στήλη' })).toBeVisible();
  await expect(shell.getByRole('heading', { name: 'Συνομιλίες' })).toBeVisible();
  await expect(shell.getByRole('button', { name: 'Damocles, μενού εφαρμογής' })).toBeVisible();
  await expect(shell.getByRole('listbox', { name: /^Συνομιλίες στο / })).toBeAttached();
  await expect(shell.locator('html')).toHaveAttribute('lang', 'el');
  await expect.poll(() => interInUse(tab)).toBe(true);
  await expect.poll(() => interInUse(shell)).toBe(true);
  // A package.nls.el.json command title and a host l10n bundle string.
  await expect.poll(() => menuLabel(app, 'damocles.showLog')).toBe(nlsEl['command.showLog.title']);
  expect((await menuLabels(app)).map((item) => item.label)).toContain('Προβολή');
}

test('the Language row saves Greek, offers Restart now, and the next launch is Greek everywhere', async ({ home, launch }) => {
  let desktop = await launch({ args: ['--lang=en-US'] });
  let tab = await activeChat(desktop.app);
  await expect(chatInput(tab)).toBeVisible();
  const shell = await shellPage(desktop.app);
  await expect(shell.getByRole('navigation', { name: 'Sidebar' })).toBeVisible();
  await expect(shell.getByRole('heading', { name: 'Chats' })).toBeVisible();
  expect(await menuLabel(desktop.app, 'damocles.showLog')).toBe('Show Log');

  const overlay = await openSettingsModal(desktop.app, 'application');
  await chooseSegment(settingsRow(overlay, 'damocles.desktop.language'), 'Ελληνικά');
  await expect.poll(() => readUserSettings(home)['damocles.desktop.language']).toBe('el');
  // The language applies at the next launch (D23); the running app stays English until then.
  await expect(overlay.getByTestId('settings-restart-banner').getByRole('button', { name: 'Restart now' })).toBeVisible();
  await expect(overlay.getByRole('heading', { name: 'Application' })).toBeVisible();
  await closeSettingsModal(overlay);

  // Restart now relaunches outside Playwright's control, so the test closes and launches as the relaunch would.
  await desktop.close();
  desktop = await launch();
  tab = await activeChat(desktop.app);
  await expectGreek(desktop.app, tab);
  const greekOverlay = await openSettingsModal(desktop.app, 'application');
  await expect(settingsRow(greekOverlay, 'damocles.desktop.language').getByRole('button', { name: 'Ελληνικά', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(greekOverlay.getByRole('heading', { name: 'Εφαρμογή' })).toBeVisible();
});

test('a project whose folder is gone shows its card in Greek in the chat list\'s place, a long Greek name wrapping inside the sidebar', async ({ home, launch }) => {
  test.setTimeout(180_000);
  writeUserSettings(home, { 'damocles.desktop.language': 'el' });
  const name = 'Αντικειμενοστραφήςπρογραμματισμός';
  const doomed = path.join(path.dirname(home.project), name);
  fs.mkdirSync(doomed, { recursive: true });
  const { app } = await launch();
  await expect((await activeChat(app)).getByPlaceholder(GREEK_PLACEHOLDER)).toBeVisible();
  await addProject(app, home.project, true, GREEK_TRUST);
  await addProject(app, doomed, true, GREEK_TRUST);
  const projects = (await shellState(app)).projects;
  const key = projects.find((project) => project.fsPath === doomed)!.key;
  const kept = projects.find((project) => project.fsPath === home.project)!.key;
  const shell = await readyShell(app);
  // the chat addProject opened in the doomed folder would stay shown after it goes (a loaded chat stays), so another project is selected
  await projectRow(shell, kept).click();
  await expect.poll(async () => (await shellState(app)).selected.projectKey).toBe(kept);
  fs.rmSync(doomed, { recursive: true, force: true, maxRetries: 10 });
  await app.evaluate(({ app: electronApp, BrowserWindow }, shellUrl) => {
    electronApp.emit('browser-window-focus', {}, BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().startsWith(shellUrl)));
  }, SHELL_URL);
  await expect.poll(async () => (await shellState(app)).projects.find((project) => project.key === key)?.presence).toBe('missing');
  await projectRow(shell, key).click();
  await expect.poll(async () => (await shellState(app)).selected.projectKey).toBe(key);

  const card = shell.getByTestId('sidebar-split').getByTestId('project-locate');
  await expect(card.getByTestId('project-locate-title')).toHaveText(`Το Damocles δεν βρίσκει το ${name}`);
  await expect(card.getByTestId('project-locate-button')).toHaveText('Εντοπισμός…');
  await expect(card.getByTestId('project-locate-remove')).toHaveText('Αφαίρεση έργου');
  await expect(shell.getByTestId('project-header-folder')).toHaveText('Ο φάκελος δεν βρέθηκε');
  await expect(shell.getByTestId('absent-project')).toHaveText(`Οι συνομιλίες του ${name} ανοίγουν ξανά μόλις επιστρέψει ο φάκελός του.`);
  // no fixed width: the title wraps onto more lines inside the card, never cut, and nothing in it is wider than the sidebar
  const fits = await card.evaluate((node) => {
    const title = node.querySelector<HTMLElement>('[data-testid="project-locate-title"]')!;
    const lineHeight = Number.parseFloat(getComputedStyle(title).lineHeight);
    return {
      card: node.scrollWidth <= node.clientWidth,
      title: title.getBoundingClientRect().right <= node.getBoundingClientRect().right + 1,
      whole: title.scrollWidth <= title.clientWidth,
      wrapped: title.getBoundingClientRect().height > lineHeight * 1.5,
    };
  });
  expect(fits).toEqual({ card: true, title: true, whole: true, wrapped: true });
});

test('a first launch takes its language from the OS locale', async ({ launch }) => {
  const { app } = await launch({ args: ['--lang=el-GR'] });
  expect(await app.evaluate(({ app: electronApp }) => electronApp.getLocale())).toMatch(/^el/);
  const tab = await activeChat(app);
  await expectGreek(app, tab);
});
