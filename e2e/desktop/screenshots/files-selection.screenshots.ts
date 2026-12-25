import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page, TestInfo } from '@playwright/test';
import { REMOTE_AUTO_FORWARD_PORTS_SETTING } from '../../../src/desktop/local-services/desktop-configuration';
import { filesRow, filesTree, focusFilesRow } from '../support/editor';
import { dragRow } from '../support/file-drops';
import { expect, test } from '../support/fixtures';
import { initRepo } from '../support/git';
import { writeUserSettings, type HermeticHome } from '../support/hermetic';
import { htmlDrag } from '../support/html-drag';
import { cleanUp, endLeftoverDaemon, LOOPBACK_ENV, LOOPBACK_TAG } from '../support/loopback';
import { newLoopbackChat, startLoopbackStub } from '../support/loopback-agent';
import { menuItem, overlayMenu, readyOverlay } from '../support/overlay';
import { allowDesignWidths, openProjectChat, saveScreenshot, saveWindowScreenshot, settled, showShellTheme, showTheme, THEMES, windowShot } from '../support/screenshots';
import { setContentSize } from '../support/settings';
import { popupPage, popupToasts, shellPage } from '../support/shell';
import { chatInput, settledBox } from '../support/ui';

// Visual parity captures of S1 to S6, Files' multi-selection, at the design's 768 and 1280 px in Dark and Light, on the design's
// sample tree.

const HOOKS = { env: { DAMOCLES_E2E_HOOKS: '1' } };
const SHELL = 'src/shell';
const SELECTED = [`${SHELL}/components`, `${SHELL}/files-tree.ts`, `${SHELL}/i18n.ts`, `${SHELL}/style.css`];
const COMMITTED = [
  '.github/workflows/ci.yml', 'docs/invariants.md', 'docs/permissions.md', 'src/core/index.ts', `${SHELL}/components/FilesSection.vue`, `${SHELL}/components/FileIcon.vue`, `${SHELL}/components/ToolPane.vue`,
  `${SHELL}/files-tree.ts`, `${SHELL}/i18n.ts`, `${SHELL}/main.ts`, `${SHELL}/style.css`, 'src/shared/file-drag.ts', 'CLAUDE.md', 'package.json', 'README.md',
];
const MODIFIED = ['docs/invariants.md', `${SHELL}/components/FilesSection.vue`, `${SHELL}/files-tree.ts`, `${SHELL}/style.css`, 'package.json'];

test.setTimeout(600_000);

function write(root: string, entries: readonly string[], text = 'sample\n'): void {
  for (const entry of entries) {
    const file = path.join(root, ...entry.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}

async function seedTree(home: HermeticHome): Promise<void> {
  await initRepo(home, home.project, { ...Object.fromEntries(COMMITTED.map((entry) => [entry, 'sample\n'])), '.gitignore': 'dist/\n' });
  write(home.project, ['dist/shell.js', `${SHELL}/layout.ts`]);
  write(home.project, MODIFIED, 'changed\n');
}

async function shootWindow(app: ElectronApplication, shell: Page, testInfo: TestInfo, name: string, before?: () => Promise<void>): Promise<void> {
  for (const width of [768, 1280]) {
    await setContentSize(app, width, 640);
    for (const theme of THEMES) {
      await showTheme(app, shell, theme);
      await before?.();
      await windowShot(app, testInfo, `${name}-en-${width}-${theme}`);
    }
  }
}

async function openTree(app: ElectronApplication, home: HermeticHome): Promise<{ shell: Page; overlay: Page; chat: Page }> {
  const chat = await openProjectChat(app, home.project);
  await allowDesignWidths(app);
  const shell = await shellPage(app);
  await filesRow(shell, 'src').click();
  await filesRow(shell, SHELL).click();
  await expect(filesRow(shell, `${SHELL}/style.css`)).toBeVisible();
  return { shell, overlay: await readyOverlay(app), chat };
}

async function select(shell: Page, rows: readonly string[]): Promise<void> {
  // the first Escape clears a pending cut, the second the selection
  await filesTree(shell).press('ControlOrMeta+a');
  for (const key of ['Escape', 'Escape']) await shell.keyboard.press(key);
  for (const row of rows) await filesRow(shell, row).click({ modifiers: ['ControlOrMeta'] });
  await expect(filesTree(shell).locator('[role="treeitem"][aria-selected="true"]')).toHaveCount(rows.length);
}

test('S1, S2 and S4: the selection, its menu and its drag', async ({ clipboard: _clipboard, home, launch }, testInfo) => {
  await seedTree(home);
  const { app } = await launch(HOOKS);
  const { shell, overlay, chat } = await openTree(app, home);
  await focusFilesRow(shell, 'CLAUDE.md');
  await shell.keyboard.press('ControlOrMeta+x');
  await expect(filesRow(shell, 'CLAUDE.md')).toHaveAttribute('data-cut', 'true');
  for (const row of SELECTED) await filesRow(shell, row).click({ modifiers: ['ControlOrMeta'] });
  // the keys draw the ring, and the pointer leaves the rows so none is hovered
  await focusFilesRow(shell, SELECTED.at(-1)!);
  await shell.mouse.move(400, 600);
  await shootWindow(app, shell, testInfo, 'S1-default');
  // Playwright's emulated focus keeps the shell page focused while the chat's page holds it
  await filesTree(shell).blur();
  await chatInput(chat).focus();
  await shootWindow(app, shell, testInfo, 'S1-unfocused');

  const menu = async (name: string, rows: readonly string[], at: string): Promise<void> => {
    await select(shell, rows);
    await shootWindow(app, shell, testInfo, name, async () => {
      if (await overlayMenu(overlay).isVisible()) {
        await overlay.keyboard.press('Escape');
        await expect(overlayMenu(overlay)).toHaveCount(0);
      }
      await filesRow(shell, at).click({ button: 'right' });
      await expect(menuItem(overlay, 'copyPath')).toBeVisible();
    });
    await overlay.keyboard.press('Escape');
    await expect(overlayMenu(overlay)).toHaveCount(0);
  };
  await menu('S2-default', SELECTED, `${SHELL}/i18n.ts`);
  await menu('S2-files', [`${SHELL}/files-tree.ts`, `${SHELL}/i18n.ts`, `${SHELL}/layout.ts`], `${SHELL}/layout.ts`);
  await menu('S2-folders', ['src/core', SHELL, 'src/shared'], SHELL);

  await select(shell, []);
  await focusFilesRow(shell, `${SHELL}/i18n.ts`);
  await shell.keyboard.press('ArrowDown');
  await shootWindow(app, shell, testInfo, 'S1-empty-selection');

  // the drag held over a folder: S1's drop state, then S4's scene
  await select(shell, SELECTED);
  for (const [name, folder] of [['S1-drop', 'src/core'], ['S4-drop', 'docs']] as const) {
    for (const width of [768, 1280]) {
      await setContentSize(app, width, 640);
      for (const theme of THEMES) {
        await showTheme(app, shell, theme);
        await htmlDrag(app, shell, { element: filesRow(shell, SELECTED.at(-1)!), x: 60 }, async (drag) => {
          const box = await settledBox(filesRow(shell, folder));
          await drag.over({ x: box.x + 60, y: box.y + box.height / 2 });
          await expect(shell.getByTestId('files-drop-hint')).toBeVisible();
          await settled(shell);
          await saveWindowScreenshot(app, testInfo, `${name}-en-${width}-${theme}`);
          await drag.cancel();
        });
      }
    }
  }
  // the drag image is drawn above the window for setDragImage, so each chip moves into view for its capture
  const chip = shell.getByTestId('files-drag-image');
  for (const [name, rows] of [['file', [`${SHELL}/files-tree.ts`]], ['folder', [`${SHELL}/components`]], ['files', [`${SHELL}/files-tree.ts`, `${SHELL}/i18n.ts`, `${SHELL}/style.css`]], ['mixed', SELECTED], ['folders', ['src/core', 'src/shared']]] as const) {
    await select(shell, rows);
    await filesRow(shell, rows[0]).evaluate((row) => {
      const data = new DataTransfer();
      row.dispatchEvent(new DragEvent('dragstart', { dataTransfer: data, bubbles: true, cancelable: true }));
      row.dispatchEvent(new DragEvent('dragend', { dataTransfer: data, bubbles: true }));
    });
    for (const theme of THEMES) {
      await showTheme(app, shell, theme);
      await chip.evaluate((element) => element.style.setProperty('top', '2rem'));
      await settled(shell);
      await saveScreenshot(shell, testInfo, `S4-chip-${name}-${theme}`, chip);
      await chip.evaluate((element) => element.style.removeProperty('top'));
    }
  }
});

test('S3, S5 and S6: the questions about several entries and the failure summary', async ({ foreground: _foreground, home, launch }, testInfo) => {
  await seedTree(home);
  write(home.project, Array.from({ length: 8 }, (_, index) => `batch/f${index}.ts`));
  for (const folder of ['d1', 'd2', 'd3']) write(home.project, [`batch/${folder}/inner.ts`]);
  const { app } = await launch(HOOKS);
  const { shell, overlay } = await openTree(app, home);
  const dialog = overlay.getByRole('alertdialog');
  const question = async (name: string): Promise<void> => {
    await expect(dialog).toBeVisible();
    for (const width of [768, 1280]) {
      await setContentSize(app, width, 640);
      for (const theme of THEMES) {
        await showShellTheme(app, theme);
        await settled(overlay);
        await saveScreenshot(overlay, testInfo, `${name}-en-${width}-${theme}`, dialog);
      }
    }
  };
  const answer = async (button: string): Promise<void> => {
    await dialog.getByRole('button', { name: button, exact: true }).click();
    await expect(dialog.getByRole('button', { name: button, exact: true })).toHaveCount(0);
  };
  const ask = async (rows: readonly string[]): Promise<void> => {
    await select(shell, rows);
    await focusFilesRow(shell, rows.at(-1)!);
    await shell.keyboard.press('Delete');
  };
  await ask([`${SHELL}/files-tree.ts`, `${SHELL}/i18n.ts`, `${SHELL}/layout.ts`]);
  await question('S3-default');
  await answer('Cancel');
  await ask(['src/core', SHELL, 'src/shared']);
  await question('S3-folders');
  await answer('Cancel');

  await select(shell, SELECTED);
  await dragRow(shell, SELECTED.at(-1)!, 'src/core', false);
  await question('S5-default');
  await answer('Cancel');

  await app.evaluate(() => {
    (globalThis as unknown as { __damoclesE2e: { failFiles(failure: object): void } }).__damoclesE2e.failFiles({ trash: 'permission denied', names: ['d1', 'f7.ts', 'core', 'shared'] });
  });
  const batch = ['d1', 'd2', 'd3', ...Array.from({ length: 8 }, (_, index) => `f${index}.ts`)].map((name) => `batch/${name}`);
  const popup = async (name: string, text: string): Promise<void> => {
    const page = await popupPage(app);
    const toast = popupToasts(page).filter({ hasText: text });
    await expect(toast).toHaveCount(1);
    await toast.hover();
    for (const theme of THEMES) {
      await showShellTheme(app, theme);
      await settled(page);
      await saveScreenshot(page, testInfo, `${name}-toast-${theme}`, toast);
    }
    await toast.getByRole('button', { name: 'Show details', exact: true }).click();
    await question(`${name}-details`);
    await answer('OK');
  };
  await filesRow(shell, 'batch').click();
  await expect(filesRow(shell, batch.at(-1)!)).toBeAttached();
  await ask(batch);
  await question('S3-mixed');
  await answer('Move to Trash');
  await question('S3-not-trashed');
  await answer('Cancel');
  await popup('S6-default', 'Damocles could not delete 2 of 11 items.');
  await ask(['src/core', 'src/shared']);
  await answer('Move to Trash');
  await answer('Cancel');
  await popup('S6-none', 'Damocles could not delete 2 of 2 items.');
});

test('S2 and S3 on a host with no trash', { tag: LOOPBACK_TAG }, async ({ foreground: _foreground, home, launch }, testInfo) => {
  const stub = await startLoopbackStub(home);
  const folder = path.join(home.root, 'p', 'damocles');
  write(folder, COMMITTED);
  writeUserSettings(home, { [REMOTE_AUTO_FORWARD_PORTS_SETTING]: false });
  const { app } = await launch(LOOPBACK_ENV);
  let failure: unknown;
  try {
    await newLoopbackChat(app, folder);
    await allowDesignWidths(app);
    const shell = await shellPage(app);
    const overlay = await readyOverlay(app);
    await filesRow(shell, 'src').click();
    await filesRow(shell, SHELL).click();
    await expect(filesRow(shell, `${SHELL}/style.css`)).toBeVisible();
    await select(shell, SELECTED);
    await shootWindow(app, shell, testInfo, 'S2-remote', async () => {
      if (await overlayMenu(overlay).isVisible()) {
        await overlay.keyboard.press('Escape');
        await expect(overlayMenu(overlay)).toHaveCount(0);
      }
      await filesRow(shell, `${SHELL}/i18n.ts`).click({ button: 'right' });
      await expect(menuItem(overlay, 'download')).toBeVisible();
    });
    await menuItem(overlay, 'delete').click();
    const dialog = overlay.getByRole('alertdialog');
    await expect(dialog).toBeVisible();
    for (const width of [768, 1280]) {
      await setContentSize(app, width, 640);
      for (const theme of THEMES) {
        await showShellTheme(app, theme);
        await settled(overlay);
        await saveScreenshot(overlay, testInfo, `S3-permanent-en-${width}-${theme}`, dialog);
      }
    }
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    await cleanUp(testInfo, failure, () => endLeftoverDaemon(app, home));
    await stub.close();
  }
});
