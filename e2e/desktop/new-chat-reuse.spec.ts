import * as path from 'node:path';
import type { ElectronApplication } from '@playwright/test';
import { expect, panelIdOf, test } from './support/fixtures';
import { openProjectChat } from './support/screenshots';
import { setContentSize } from './support/settings';
import { shellPage, shellState } from './support/shell';
import { clickSectionAction } from './support/shell-ui';
import { withStub } from './support/worktree-chat';
import { worktreeRepo } from './support/worktree-repo';

// New Chat on an empty new chat focuses it instead of opening another, also in a trusted git project, where core reports every
// chat's worktree state.

// Hand off stays a header button only while the chat is at least 25rem wide.
const DEFAULT_WINDOW = [1280, 820] as const;

const chatPageCount = (app: ElectronApplication): Promise<number> =>
  app.evaluate(({ webContents }) => webContents.getAllWebContents().filter((contents) => !contents.isDestroyed() && contents.getURL().includes('/panel/')).length);

test('New Chat on the empty new chat of a trusted git project keeps that chat and opens no page', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  await withStub(home, {}, async () => {
    const { app } = await launch();
    const tab = await openProjectChat(app, repo.project);
    await setContentSize(app, ...DEFAULT_WINDOW);
    // Hand off shows once core reported the chat's worktree state (none, in the project folder)
    await expect(tab.getByTestId('chat-header-hand-off')).toBeVisible();
    const chatId = `new:${panelIdOf(tab)}`;
    await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(chatId);
    const pages = await chatPageCount(app);

    const shell = await shellPage(app);
    await clickSectionAction(shell, 'new-chat');
    const projectKey = (await shellState(app)).selected.projectKey;
    await shell.evaluate((key) => window.damoclesShell!.newChat(key), projectKey);

    expect((await shellState(app)).selected.chatId).toBe(chatId);
    expect(await chatPageCount(app)).toBe(pages);
  });
});
