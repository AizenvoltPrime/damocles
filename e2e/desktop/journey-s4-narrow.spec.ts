import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './support/fixtures';
import { git, initRepo } from './support/git';
import { overlayMenu, readyOverlay } from './support/overlay';
import { openProjectChat, settled } from './support/screenshots';
import { shellPage, shellState } from './support/shell';
import { dockLayout, paneSash, toolPane } from './support/dock';
import { fitViewport, JOURNEY_VIEWPORTS, reachTool, seedViewport } from './support/journeys';
import { pageOverflow } from './support/ui';

// Journey S4 on a real history; docs/development.md, Journey specs, names the specs that cover its other items.

const SUBJECT = 'Split pane model';
// CSS px a sash is dragged by
const SASH_DRAG = 24;

/** Drags `handle` by `dx`, `dy` CSS px with the primary button, in small steps so every pointermove lands. */
async function dragBy(shell: Page, handle: Locator, dx: number, dy: number): Promise<void> {
  await settled(shell);
  const box = await handle.boundingBox();
  if (!box) throw new Error('the sash is not shown');
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await shell.mouse.move(x, y);
  await shell.mouse.down();
  await shell.mouse.move(x + dx, y + dy, { steps: 6 });
  await shell.mouse.up();
}

for (const viewport of JOURNEY_VIEWPORTS) {
  test(`S4 journey at ${viewport.name}: the Graph tab, Search split below it, its sash dragged, and unsplit, a commit's details card from its row, and the sidebar's width sash dragged`, async ({ foreground: _foreground, home, launch }) => {
    test.setTimeout(180_000);
    const repo = path.join(home.root, 'p', 'damocles');
    await initRepo(home, repo, { 'src/layout.ts': 'export const MIN_SIDEBAR_WIDTH = 220;\n' });
    fs.writeFileSync(path.join(repo, 'src', 'panes.ts'), 'export const panes = [];\n');
    await git(home, repo, 'add', '-A');
    await git(home, repo, 'commit', '-q', '-m', SUBJECT, '-m', 'Fixes #57');
    seedViewport(home, viewport);
    const { app } = await launch();
    await fitViewport(app, viewport);
    await openProjectChat(app, repo);
    const shell = await shellPage(app);
    const graph = toolPane(shell, 'graph');

    await test.step('the Graph tab opens the history, whose toolbar shows while the pane is hovered', async () => {
      await reachTool(app, shell, 'graph');
      await expect(graph).toBeVisible();
      await graph.getByTestId('sidebar-section-header').hover();
      await expect(graph.getByRole('button', { name: 'Go to Current History Item', exact: true })).toBeVisible();
    });

    await test.step('Split below… stacks Search under the Graph, its query keeps what is typed, and Unsplit Search takes it away', async () => {
      const overlay = await readyOverlay(app);
      await graph.getByRole('button', { name: 'Split below…', exact: true }).click();
      const searchItem = overlay.getByRole('menuitem', { name: 'Search', exact: true });
      await expect(searchItem).toBeVisible();
      await searchItem.click();
      await expect(overlayMenu(overlay)).toHaveCount(0);
      const search = toolPane(shell, 'search');
      await expect(search).toBeVisible();
      await expect(graph).toBeVisible();
      const query = search.getByLabel('Search: Type Search Term and press Enter to search', { exact: true });
      await query.fill('MIN_SIDEBAR_WIDTH');
      await expect(query).toHaveValue('MIN_SIDEBAR_WIDTH');
      // the pane sash: Home leaves Search its least height, and a drag up gives it as many px more, which main saves
      const sash = paneSash(shell, 'search');
      await sash.focus();
      await sash.press('Home');
      const least = Number(await sash.getAttribute('aria-valuemin'));
      await expect(sash).toHaveAttribute('aria-valuenow', String(least));
      await dragBy(shell, sash, 0, -SASH_DRAG);
      await expect(sash).toHaveAttribute('aria-valuenow', String(least + SASH_DRAG));
      await expect.poll(async () => (await dockLayout(app)).splits.find((split) => split.tool === 'search')?.size).toBe(least + SASH_DRAG);
      await search.getByRole('button', { name: 'Unsplit Search', exact: true }).click();
      await expect(search).toBeHidden();
      await expect(graph).toBeVisible();
    });

    await test.step('a history row opens its commit\'s details card with the message; Close commit details closes it', async () => {
      await graph.getByRole('treeitem', { name: SUBJECT }).click();
      const overlay = await readyOverlay(app);
      const card = overlay.getByTestId('commit-flyout').and(overlay.getByRole('dialog', { name: SUBJECT }));
      await expect(card).toBeVisible();
      await expect(card).toContainText('Fixes #57');
      await card.getByRole('button', { name: 'Close commit details', exact: true }).click();
      await expect(card).toBeHidden();
    });

    await test.step('the width sash: Home makes the sidebar its narrowest, a drag right widens it by as many px as the window leaves room for, which main saves, and the sidebar holds its minimum with nothing overflowing', async () => {
      const sash = shell.getByRole('separator', { name: 'Resize sidebar', exact: true });
      await sash.focus();
      await sash.press('Home');
      const least = Number(await sash.getAttribute('aria-valuemin'));
      const most = Number(await sash.getAttribute('aria-valuemax'));
      await expect(sash).toHaveAttribute('aria-valuenow', String(least));
      await dragBy(shell, sash, SASH_DRAG, 0);
      // the narrowest window can leave the sidebar no room past its minimum
      await expect(sash).toHaveAttribute('aria-valuenow', String(Math.min(least + SASH_DRAG, most)));
      await settled(shell);
      // aria-valuemin is the minimum rounded up, and the sidebar's own width keeps the fraction, as the saved width does
      const width = (await shell.getByTestId('sidebar').boundingBox())!.width;
      expect(width).toBeGreaterThan(least - 1);
      await expect.poll(async () => (await shellState(app)).layout.sidebarWidth).toBeCloseTo(width, 2);
      await expect.poll(() => pageOverflow(shell)).toEqual([]);
    });
  });
}
