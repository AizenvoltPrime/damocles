import * as path from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { activeChat, expect, test } from '../support/fixtures';
import { seedStoredChat } from '../support/journeys';
import { rest, setFont, setPageSize, setReducedMotion, settled, shot, showShellTheme, THEMES, windowShot, openProjectChat, type Theme } from '../support/screenshots';
import { setContentSize } from '../support/settings';
import { shellState, viewBounds } from '../support/shell';
import { clickChat, clickRowAction, readyShell } from '../support/shell-ui';
import { awaitTurnEnd } from '../support/ui';
import { optIn, send, withStub } from '../support/worktree-chat';
import { worktreeRepo } from '../support/worktree-repo';

// Review captures of the Starred strip and of a starred worktree chat's header, named <surface>-<state>-<theme>-<px> or -reduced.
const WIDTH = 1440;
const HEIGHT = 900;
const FONTS = [13, 16] as const;
// With a live worktree chip the chat header folds at 53rem and 43rem of panel width (ChatHeader.vue WIDE_REM, ROOMY_REM plus
// CHIP_FOLD_REM); one capture inside each band, in rem of the pass's font.
const HEADER_BANDS = [['wide', 60], ['roomy', 48], ['narrow', 36]] as const;
const STARRED = ['Rate-limit the /login route', 'Add a test for the 429 case', 'Write the release notes for the rate limiter and its settings'] as const;
const UNSTARRED = 'Profile the session store';

const passes = (): Array<{ theme: Theme; font: number }> => THEMES.flatMap((theme) => FONTS.map((font) => ({ theme, font })));

/** The theme and host font on the shell, the overlay and, when given, a chat page. */
async function look(app: ElectronApplication, theme: Theme, font: number, tab?: Page): Promise<void> {
  await showShellTheme(app, theme);
  await setFont(app, font);
  if (tab) {
    await tab.evaluate((size) => document.documentElement.style.setProperty('--d-font-size', `${size}px`), font);
    await expect(tab.locator('body')).toHaveAttribute('data-vscode-theme-kind', `vscode-${theme}`);
    await settled(tab);
  }
}

interface StripPlace {
  readonly height: number;
  readonly viewTop: number;
}

/** The strip's height and the chat view's top once main has laid the view right under the strip (R8). */
async function stripPlace(app: ElectronApplication, shell: Page, strip: Locator, chat: Page): Promise<StripPlace> {
  await settled(shell);
  let place: StripPlace | undefined;
  await expect.poll(async () => {
    const box = await strip.boundingBox();
    const view = await viewBounds(app, chat);
    if (!box) return Number.POSITIVE_INFINITY;
    place = { height: box.height, viewTop: view.y };
    return Math.abs(view.y - (box.y + box.height));
  }).toBeLessThanOrEqual(1);
  return place!;
}

// The open chat's tab is raised in the header's color and joins it; with an unstarred chat open every tab is flat.
test('the Starred strip with an open, a hovered and no raised tab keeps one height and the chat view under it', async ({ foreground: _foreground, home, launch }, testInfo) => {
  test.setTimeout(600_000);
  const ids = STARRED.map((title, index) => seedStoredChat(home, home.project, { title, at: new Date(Date.now() - (STARRED.length - index) * 60_000) }));
  const unstarred = seedStoredChat(home, home.project, { title: UNSTARRED, at: new Date(Date.now() - (STARRED.length + 1) * 60_000) });
  await withStub(home, {}, async () => {
    const { app } = await launch();
    await setContentSize(app, WIDTH, HEIGHT);
    await openProjectChat(app, home.project);
    const shell = await readyShell(app);
    for (const id of ids) await clickRowAction(shell, id, 'star');
    await expect.poll(async () => (await shellState(app)).starred.map((star) => star.id)).toEqual(ids);
    await clickChat(shell, ids[0]!);
    await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(ids[0]);
    const chat = await activeChat(app);
    const tabs = shell.getByRole('tablist', { name: 'Starred chats', exact: true });
    const strip = shell.getByTestId('starred-tabs');
    const open = tabs.getByRole('tab', { name: STARRED[0] });
    const hovered = tabs.getByRole('tab', { name: STARRED[1] });
    await expect(open).toHaveAttribute('aria-selected', 'true');

    for (const { theme, font } of passes()) {
      await look(app, theme, font);
      await rest(shell);
      const atRest = await stripPlace(app, shell, strip, chat);
      await windowShot(app, testInfo, `starred-strip-open-${theme}-${font}`);
      await shot(shell, testInfo, `starred-strip-open-element-${theme}-${font}`, strip);

      await hovered.hover();
      await expect(hovered.getByTestId('starred-tab-unstar')).toHaveCSS('opacity', '1');
      expect(await stripPlace(app, shell, strip, chat)).toEqual(atRest);
      await windowShot(app, testInfo, `starred-strip-hover-${theme}-${font}`);
      await shot(shell, testInfo, `starred-strip-hover-element-${theme}-${font}`, strip);

      await clickChat(shell, unstarred);
      await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(unstarred);
      await expect(tabs.locator('[aria-selected="true"]')).toHaveCount(0);
      await expect(strip.getByTestId('tab-contour')).toHaveCount(0);
      await rest(shell);
      await windowShot(app, testInfo, `starred-strip-unstarred-open-${theme}-${font}`);
      await shot(shell, testInfo, `starred-strip-unstarred-open-element-${theme}-${font}`, strip);
      await clickChat(shell, ids[0]!);
      await expect(open).toHaveAttribute('aria-selected', 'true');
    }

    await look(app, 'dark', 13);
    await setReducedMotion(app, true);
    await rest(shell);
    const atRest = await stripPlace(app, shell, strip, chat);
    await hovered.hover();
    await expect(hovered.getByTestId('starred-tab-unstar')).toHaveCSS('opacity', '1');
    expect(await stripPlace(app, shell, strip, chat)).toEqual(atRest);
    await windowShot(app, testInfo, 'starred-strip-hover-reduced');
    await setReducedMotion(app, false);
  });
});

test('the chat header of a starred worktree chat: its star and quiet branch line in every width band', async ({ foreground: _foreground, home, launch }, testInfo) => {
  test.setTimeout(480_000);
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  const prompt = 'Fix the login redirect';
  await withStub(home, {}, async () => {
    const { app } = await launch();
    await setContentSize(app, WIDTH, HEIGHT);
    await openProjectChat(app, repo.project);
    const tab = await optIn(app);
    await send(tab, prompt);
    await expect(tab.getByText(`Echo: ${prompt}`, { exact: true })).toBeVisible({ timeout: 60_000 });
    await awaitTurnEnd(tab);
    const header = tab.getByTestId('chat-header');
    await expect(header.getByTestId('chat-header-worktree')).toBeVisible({ timeout: 60_000 });
    const star = header.getByRole('button', { name: 'Star chat', exact: true });
    await star.click();
    await expect(star).toHaveAttribute('aria-pressed', 'true');

    for (const { theme, font } of passes()) {
      await look(app, theme, font, tab);
      for (const [band, rem] of HEADER_BANDS) {
        await setPageSize(tab, rem * font, HEIGHT);
        await expect(header).toHaveAttribute('data-width', band);
        await expect(star).toBeVisible();
        await expect(header.getByTestId('chat-header-worktree')).toBeVisible();
        await shot(tab, testInfo, `chat-header-starred-${band}-${theme}-${font}`, header);
      }
    }

    await look(app, 'dark', 13, tab);
    await tab.emulateMedia({ reducedMotion: 'reduce' });
    await setPageSize(tab, HEADER_BANDS[0][1] * 13, HEIGHT);
    await expect(header).toHaveAttribute('data-width', 'wide');
    await shot(tab, testInfo, 'chat-header-starred-reduced', header);
    await tab.emulateMedia({ reducedMotion: null });
  });
});
