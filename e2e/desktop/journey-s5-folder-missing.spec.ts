import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, test } from './support/fixtures';
import { pauseRelocationAfter } from './support/projects';
import { readyShell, projectsList } from './support/shell-ui';
import { answerDialogs, answerOpenDialog, TRUST_PROMPT } from './support/ui';
import { fitViewport, folderOnAbsentVolume, JOURNEY_VIEWPORTS, seedStoredChat, seedViewport } from './support/journeys';

// Journey S5 on real folders; docs/development.md, Journey specs, names the specs that cover its other items.

const MIGRATE = 'Migrate posts to MDX';
// main's question before it moves a project's chats (locate-project.ts)
const MOVE_CHATS = '\'s chats to ';
// preflight's sameFolder refusal as main words it (locate-project.ts relocationText)
const SAME_FOLDER = 'You picked the project\'s own folder.';

for (const viewport of JOURNEY_VIEWPORTS) {
  test(`S5 journey at ${viewport.name}: a missing folder's card shows a refusal under Locate… and then locates it, a paused move says why, Retry runs it to Updating artifacts and then finishes it, and an unavailable folder's project is removed from its card`, async ({ foreground: _foreground, home, launch }) => {
    test.setTimeout(300_000);
    const blog = path.join(home.root, 'p', 'blog');
    const moved = path.join(home.root, 'archive', 'blog');
    fs.mkdirSync(moved, { recursive: true });
    seedStoredChat(home, blog, { title: MIGRATE, at: new Date(Date.now() - 120_000) });
    seedStoredChat(home, blog, { title: 'Fix the RSS feed', at: new Date(Date.now() - 60_000) });
    const photos = await folderOnAbsentVolume('photos');
    fs.writeFileSync(path.join(home.userData, 'projects.json'), JSON.stringify({ version: 1, projects: [blog, photos] }));
    seedViewport(home, viewport);
    const { app } = await launch({ env: { DAMOCLES_E2E_HOOKS: '1' } });
    await fitViewport(app, viewport);
    await answerDialogs(app, { [TRUST_PROMPT]: 'Trust Folder', [MOVE_CHATS]: 'Move Chats' });
    await pauseRelocationAfter(app, 1, 'pause');
    const shell = await readyShell(app);
    const rail = projectsList(shell);
    const blogAvatar = rail.getByRole('option', { name: /^blog, This computer/ });
    const photosAvatar = rail.getByRole('option', { name: /^photos, This computer/ });

    await test.step('blog\'s card says Damocles can\'t find it and where it was; its avatar names the state', async () => {
      await blogAvatar.click();
      await expect(blogAvatar).toHaveAccessibleName('blog, This computer, Folder not found');
      await expect(shell.getByRole('region', { name: 'Damocles can\'t find blog', exact: true })).toContainText(blog);
    });

    await test.step('Locate… onto blog\'s own old path is refused: the card stays and says why under Locate…, and the alert speaks it', async () => {
      const missing = shell.getByRole('region', { name: 'Damocles can\'t find blog', exact: true });
      const locate = missing.getByRole('button', { name: 'Locate…', exact: true });
      await answerOpenDialog(app, blog);
      await locate.click();
      const reason = missing.getByText(SAME_FOLDER, { exact: true });
      await expect(reason).toBeVisible({ timeout: 30_000 });
      await expect(shell.getByRole('alert').filter({ hasText: SAME_FOLDER })).toHaveText(SAME_FOLDER);
      await expect(locate).toBeEnabled();
      const button = await locate.boundingBox();
      const shown = await reason.boundingBox();
      expect(shown!.y).toBeGreaterThanOrEqual(button!.y + button!.height);
      await expect(blogAvatar).toHaveAccessibleName('blog, This computer, Folder not found');
    });

    await test.step('Locate… moves its chats until the move pauses, which the card says why; Retry runs on to Updating artifacts, where it pauses again, and the next Retry finishes it and the chats list again', async () => {
      await answerOpenDialog(app, moved);
      await shell.getByRole('region', { name: 'Damocles can\'t find blog', exact: true }).getByRole('button', { name: 'Locate…', exact: true }).click();
      const moving = shell.getByRole('region', { name: 'Moving blog\'s chats', exact: true });
      await expect(moving.getByRole('heading', { name: 'Moving blog\'s chats', exact: true })).toBeVisible({ timeout: 60_000 });
      await expect(moving).toContainText('The move was stopped.', { timeout: 60_000 });
      await expect(blogAvatar).toHaveAccessibleName('blog, This computer, Move paused');
      // the hook fired once; this one stops the retried move as its artifacts step starts, every chat moved
      await pauseRelocationAfter(app, 0, 'pause', 'artifacts');
      await moving.getByRole('button', { name: 'Retry', exact: true }).click();
      await expect(moving.getByText('Paused. Updating artifacts: 2 of 2 chats', { exact: true })).toBeVisible({ timeout: 60_000 });
      await expect(moving.getByRole('progressbar')).toBeVisible();
      await moving.getByRole('button', { name: 'Retry', exact: true }).click();
      await expect(moving).toHaveCount(0, { timeout: 60_000 });
      await expect(shell.getByRole('listbox', { name: 'Chats in blog', exact: true }).getByRole('option', { name: MIGRATE })).toBeVisible({ timeout: 60_000 });
      await expect(blogAvatar).toHaveAccessibleName('blog, This computer');
    });

    await test.step('photos\' card says its volume is not connected, its avatar and tooltip name the state, and Remove project removes it', async () => {
      await expect(photosAvatar).toHaveAccessibleName('photos, This computer, Not available', { timeout: 30_000 });
      await photosAvatar.click();
      const unavailable = shell.getByRole('region', { name: 'Damocles can\'t find photos', exact: true });
      await expect(unavailable).toContainText('not connected');
      // a hover at the point the click landed sends no pointer move, so the pointer leaves the avatar first
      await unavailable.hover();
      await photosAvatar.hover();
      const tooltip = shell.getByTestId('rail-tooltip').filter({ hasText: 'photos' });
      await expect(tooltip.filter({ visible: true })).toContainText('Not available');
      // the tooltip is hoverable (WCAG 1.4.13) and may cover the card's button, so Escape dismisses it first
      await projectsList(shell).press('Escape');
      await expect(tooltip).toBeHidden();
      await unavailable.getByRole('button', { name: 'Remove project', exact: true }).click();
      await expect(photosAvatar).toHaveCount(0);
      await expect(unavailable).toHaveCount(0);
      await expect(blogAvatar).toBeVisible();
    });
  });
}
