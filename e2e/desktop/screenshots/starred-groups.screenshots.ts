import type { Locator } from '@playwright/test';
import { expect, test } from '../support/fixtures';
import { seedStubModel } from '../support/hermetic';
import { fitPaneRun } from '../support/journeys';
import { startOpenAIStub } from '../support/openai-stub';
import { confirmDialog, menuItem, overlayMenu, readyOverlay } from '../support/overlay';
import { dismiss, openProjectChat, rest, shot, shotAround, showShellTheme, windowShot } from '../support/screenshots';
import { readyShell } from '../support/shell-ui';
import { routeStripRuns, seedStrip, seedStripChats } from '../support/starred-strip';

// Review captures of S1 (strip), S2 (group editor) and S3 (menus and confirm) beside the design's screens, on S1's default
// strip at the design's chat pane widths, in the design's dark palette. Named starred-groups-<surface>-<px>.
const WIDTHS = [480, 800, 1280] as const;
// px of the strip around a group box: a corner badge and a raised member's flares reach past it
const AROUND = 10;

// a chip's parent is its group's box
const groupBox = (chip: Locator): Locator => chip.locator('xpath=..');

test('S1-S3: the strip with groups, a collapsed group\'s badge, a raised member, the group editor, the menus and the Unstar group confirm at 480, 800 and 1280 px of chat pane', async ({ foreground: _foreground, home, launch }, testInfo) => {
  test.setTimeout(480_000);
  const stub = await startOpenAIStub();
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  try {
    seedStubModel(home, stub.baseUrl);
    const ids = seedStripChats(home);
    routeStripRuns(stub, home, held);
    const { app } = await launch();
    await openProjectChat(app, home.project);
    const shell = await readyShell(app);
    await seedStrip(app, shell, ids);
    await showShellTheme(app, 'dark');
    const strip = shell.getByTestId('starred-tabs');
    const tab = (name: string): Locator => strip.getByRole('tab', { name, exact: true });
    const auth = tab('Auth, group, 2 chats');
    const infra = tab('Infra, group, 3 chats, 1 needs you');

    for (const width of WIDTHS) {
      await fitPaneRun(app, { name: `${width} px`, pane: width });
      await rest(shell);
      await windowShot(app, testInfo, `starred-groups-window-${width}`);
      await shot(shell, testInfo, `starred-groups-strip-${width}`, strip);
      await infra.scrollIntoViewIfNeeded();
      await rest(shell);
      await shotAround(shell, testInfo, `starred-groups-collapsed-badge-${width}`, groupBox(infra), AROUND);
      await auth.scrollIntoViewIfNeeded();
      await rest(shell);
      await shotAround(shell, testInfo, `starred-groups-raised-member-${width}`, groupBox(auth), AROUND);

      const overlay = await readyOverlay(app);
      // S2's rename state, opened by F2
      await auth.focus();
      await shell.keyboard.press('F2');
      const editor = overlay.getByTestId('overlay-star-group-editor');
      await expect(editor).toBeVisible();
      await windowShot(app, testInfo, `starred-groups-editor-${width}`);
      await shot(overlay, testInfo, `starred-groups-editor-element-${width}`, editor);
      await dismiss(app, overlay, editor);

      // S3's default state: the tab menu, from the keyboard, with Add to group open
      await tab('Release notes').focus();
      await shell.keyboard.press('Shift+F10');
      await expect(overlayMenu(overlay)).toBeVisible();
      await menuItem(overlay, 'addToGroup').focus();
      await overlay.keyboard.press('ArrowRight');
      await expect(overlay.getByTestId('overlay-submenu')).toBeVisible();
      await windowShot(app, testInfo, `starred-groups-tab-menu-${width}`);
      await overlay.keyboard.press('Escape');
      await dismiss(app, overlay, overlayMenu(overlay));

      // S3's group-menu state, from the pointer
      await infra.click({ button: 'right' });
      await expect(overlayMenu(overlay)).toBeVisible();
      await windowShot(app, testInfo, `starred-groups-group-menu-${width}`);

      // S3's confirm state
      await menuItem(overlay, 'unstarGroup').click();
      const confirm = confirmDialog(overlay);
      await expect(confirm).toBeVisible();
      await windowShot(app, testInfo, `starred-groups-confirm-${width}`);
      await shot(overlay, testInfo, `starred-groups-confirm-element-${width}`, confirm);
      await dismiss(app, overlay, confirm);
      await expect(infra).toBeVisible();
    }
  } finally {
    release();
    await stub.close();
  }
});
