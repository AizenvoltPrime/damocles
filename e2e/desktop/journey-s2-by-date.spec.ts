import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './support/fixtures';
import { initRepo } from './support/git';
import { openProjectChat } from './support/screenshots';
import { shellPage } from './support/shell';
import { projectsList } from './support/shell-ui';
import { addProject, answerDialogs, TRUST_PROMPT } from './support/ui';
import { foldTools, toolPane, unfoldTools } from './support/dock';
import { fitViewport, JOURNEY_VIEWPORTS, reachTool, seedStoredChat, seedViewport } from './support/journeys';

// Journey S2 on stored chats; docs/development.md, Journey specs, names the specs that cover its other items.

const DRAFT = 'Draft release notes';
const PRICING = 'Review the pricing page';
const BUMP = 'Bump the MCP client';

const minutesAgo = (minutes: number): Date => new Date(Date.now() - minutes * 60_000);
const chatsIn = (shell: Page, project: string): Locator => shell.getByRole('listbox', { name: `Chats in ${project}`, exact: true });

for (const viewport of JOURNEY_VIEWPORTS) {
  test(`S2 journey at ${viewport.name}: a tag chip filters the date view, a search with no match says so and clears, another project keeps the view, and Unfold tools leads to trusting its repository`, async ({ home, launch }) => {
    test.setTimeout(240_000);
    const website = path.join(home.root, 'p', 'website');
    fs.mkdirSync(website, { recursive: true });
    const piAgent = path.join(home.root, 'p', 'pi-agent');
    await initRepo(home, piAgent);
    seedStoredChat(home, website, { title: DRAFT, at: minutesAgo(3) });
    seedStoredChat(home, website, { title: PRICING, at: minutesAgo(2), tag: 'review' });
    seedStoredChat(home, website, { title: 'Review the docs navigation', at: minutesAgo(1), tag: 'review' });
    seedStoredChat(home, piAgent, { title: BUMP, at: minutesAgo(1) });
    seedViewport(home, viewport);
    const { app } = await launch();
    await fitViewport(app, viewport);
    await openProjectChat(app, website);
    const shell = await shellPage(app);
    const rail = projectsList(shell);
    const grouping = shell.getByRole('radiogroup', { name: 'Group chats by', exact: true });
    const byDate = grouping.getByRole('radio', { name: 'Group by date', exact: true });
    await rail.getByRole('option', { name: 'website, This computer', exact: true }).click();
    await expect(chatsIn(shell, 'website').getByRole('option', { name: DRAFT })).toBeVisible();
    await byDate.click();
    await expect(byDate).toBeChecked();

    await test.step('website has no repository: Changes offers Initialize Repository and Clone Repository, then the tools fold', async () => {
      const changes = await reachTool(app, shell, 'scm');
      await expect(changes.getByRole('button', { name: 'Initialize Repository', exact: true })).toBeVisible({ timeout: 30_000 });
      await expect(changes.getByRole('button', { name: 'Clone Repository', exact: true })).toBeVisible();
      await foldTools(shell).click();
      await expect(unfoldTools(shell)).toBeVisible();
      await expect(changes).toBeHidden();
    });

    // pi-agent's chat keeps its own layout, also once it parks, so it is added once the tools are folded
    await addProject(app, piAgent, false);
    await rail.getByRole('option', { name: 'website, This computer', exact: true }).click();
    await expect(chatsIn(shell, 'website').getByRole('option', { name: DRAFT })).toBeVisible();

    const chip = shell.getByRole('button', { name: 'review, 2 chats', exact: true });
    await test.step('the review chip keeps only the chats tagged review', async () => {
      await chip.click();
      await expect(chip).toHaveAttribute('aria-pressed', 'true');
      await expect(chatsIn(shell, 'website').getByRole('option', { name: DRAFT })).toBeHidden();
      await expect(chatsIn(shell, 'website').getByRole('option', { name: PRICING })).toBeVisible();
    });

    await test.step('a search nothing matches says No chats found; emptying the searchbox and turning the chip off lists every chat again', async () => {
      await shell.getByRole('button', { name: 'Search chats', exact: true }).click();
      const search = shell.getByRole('searchbox', { name: 'Search chats', exact: true });
      await expect(search).toBeVisible();
      await search.fill('zzz');
      await expect(shell.getByText('No chats found', { exact: true })).toBeVisible();
      await search.fill('');
      await expect(shell.getByText('No chats found', { exact: true })).toBeHidden();
      await expect(chatsIn(shell, 'website').getByRole('option', { name: PRICING })).toBeVisible();
      await expect(chatsIn(shell, 'website').getByRole('option', { name: DRAFT })).toBeHidden();
      await chip.click();
      await expect(chip).toHaveAttribute('aria-pressed', 'false');
      await expect(chatsIn(shell, 'website').getByRole('option', { name: DRAFT })).toBeVisible();
    });

    await test.step('pi-agent lists its own chats, still by date: the grouping is one choice for every project', async () => {
      await rail.getByRole('option', { name: 'pi-agent, This computer', exact: true }).click();
      await expect(chatsIn(shell, 'pi-agent')).toContainText(BUMP);
      await expect(byDate).toBeChecked();
    });

    await test.step('Unfold tools shows Changes asking to trust pi-agent; trusted, it offers the commit message', async () => {
      await unfoldTools(shell).click();
      const changes = toolPane(shell, 'scm');
      const trust = changes.getByRole('button', { name: 'Trust folder', exact: true });
      await expect(trust).toBeVisible({ timeout: 30_000 });
      await answerDialogs(app, { [TRUST_PROMPT]: 'Trust Folder' });
      await trust.click();
      await expect(changes.getByRole('textbox', { name: 'Commit message', exact: true })).toBeVisible({ timeout: 30_000 });
    });
  });
}
