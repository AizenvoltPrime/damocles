import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { expect, test } from './support/fixtures';
import { git } from './support/git';
import type { HermeticHome } from './support/hermetic';
import { readyOverlay } from './support/overlay';
import { openProjectChat } from './support/screenshots';
import { shellPage, shellState } from './support/shell';
import { chatList, clickRowAction, clickSectionAction, cssString, listChats } from './support/shell-ui';
import { growDock, shrinkDock } from './support/dock';
import { filesRow } from './support/editor';
import { dragRow } from './support/projects';
import { awaitTurnEnd } from './support/ui';
import { groupKeys, liveRecords, optIn, send, shownFolder, withStub } from './support/worktree-chat';
import { worktreeRepo, type RegistryRecord } from './support/worktree-repo';
import { dragAlongStrip, escapeRegExp, fitViewport, JOURNEY_VIEWPORTS, reachTool, seedStoredChat, seedViewport, yesterdayNoon } from './support/journeys';

// Journey S1 on real worktrees; docs/development.md, Journey specs, names the specs that cover its other items.

const KEPT = 'Write the failing test';
const LANDED = 'Land the invariants pass';
const YESTERDAY = 'Triage the flaky reconnect';

/** Opts a new chat into a worktree, runs one turn there, and resolves the worktree's record once no chat holds it. */
async function worktreeChat(app: ElectronApplication, home: HermeticHome, prompt: string): Promise<RegistryRecord> {
  const before = new Set(liveRecords(home).map((record) => record.id));
  const tab = await optIn(app);
  await send(tab, prompt);
  await expect(tab.getByText(`Echo: ${prompt}`, { exact: true })).toBeVisible({ timeout: 60_000 });
  await awaitTurnEnd(tab);
  let record: RegistryRecord | undefined;
  await expect.poll(() => (record = liveRecords(home).find((each) => !before.has(each.id)))).toBeDefined();
  await expect.poll(async () => (await listChats(app)).worktrees.find((group) => group.key === record!.id)?.finish?.busy, { timeout: 60_000 }).toBe(false);
  return record!;
}

// A worktree group's header, whose name starts with its branch; a chat row's starts with its title.
const groupOption = (shell: Page, branch: string): Locator => chatList(shell).getByRole('option', { name: new RegExp(`^${escapeRegExp(branch)}, `) });
const chatOption = (shell: Page, title: string): Locator => chatList(shell).getByRole('option', { name: title });

const chatIdOf = async (app: ElectronApplication, title: string): Promise<string> => {
  const found = (await listChats(app)).chats.find((chat) => chat.title === title);
  if (!found) throw new Error(`no chat titled ${title}`);
  return found.id;
};

for (const viewport of JOURNEY_VIEWPORTS) {
  test(`S1 journey at ${viewport.name}: a worktree group folds and moves by drag, Date groups by day, Clean up deletes a merged worktree with its chats (Keep is the default), Starred tabs reorder by drag, and Files refuses a name that exists and commits one with Enter or blur`, async ({ foreground: _foreground, home, launch }) => {
    test.setTimeout(480_000);
    const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
    seedStoredChat(home, repo.project, { title: YESTERDAY, at: yesterdayNoon() });
    seedViewport(home, viewport);
    await withStub(home, {}, async () => {
      const { app } = await launch();
      await fitViewport(app, viewport);
      await openProjectChat(app, repo.project);
      const shell = await shellPage(app);
      // Source control loaded, so a merge made outside the app reaches the groups through its ref events
      await reachTool(app, shell, 'scm');
      const kept = await worktreeChat(app, home, KEPT);
      const landed = await worktreeChat(app, home, LANDED);
      fs.writeFileSync(path.join(landed.workingFolder, 'invariants.md'), '# Invariants\n');
      await git(home, landed.workingFolder, 'add', '-A');
      await git(home, landed.workingFolder, 'commit', '-q', '-m', 'Add the invariants pass');
      await git(home, repo.root, 'merge', '--no-ff', '-m', 'Merge the invariants pass', landed.branch!);
      const grouping = shell.getByRole('radiogroup', { name: 'Group chats by', exact: true });
      // the steps on the chat list need both groups on screen, which the narrowest window leaves only with the dock at its least
      await shrinkDock(shell);
      // the merge adds a line to its group, which moves every row under it
      await expect(groupOption(shell, landed.branch!)).toHaveAccessibleName(/, merged into main, /, { timeout: 60_000 });

      await test.step('a worktree group folds its chats away and unfolds them', async () => {
        const group = groupOption(shell, kept.branch!);
        await group.click();
        await expect(group).toHaveAccessibleName(/, collapsed$/);
        await expect(chatOption(shell, KEPT)).toBeHidden();
        await group.click();
        await expect(group).toHaveAccessibleName(/, expanded$/);
        await expect(chatOption(shell, KEPT)).toBeVisible();
      });

      await test.step('a worktree group dragged above another lands there, main saves the order, and the move is announced', async () => {
        // groups no saved order names lead, newest first
        await expect.poll(async () => (await groupKeys(shell)).filter((key) => key !== 'project')).toEqual([landed.id, kept.id]);
        const dragged = chatList(shell).locator(`[data-drag-id=${cssString(kept.id)}]`);
        await dragRow(shell, groupOption(shell, kept.branch!), groupOption(shell, landed.branch!), 'above', dragged);
        await expect.poll(async () => (await shellState(app)).chatList?.worktreeOrder).toEqual([kept.id, landed.id]);
        await expect.poll(async () => (await groupKeys(shell)).filter((key) => key !== 'project')).toEqual([kept.id, landed.id]);
        await expect(shell.getByTestId('chat-group-moved')).toHaveText(`${kept.branch!} moved to position 1 of 2`);
      });

      await test.step('Group by date lists the chats under their days, and Group by worktree brings the groups back', async () => {
        await grouping.getByRole('radio', { name: 'Group by date', exact: true }).click();
        await expect(grouping.getByRole('radio', { name: 'Group by date', exact: true })).toBeChecked();
        await expect(chatList(shell).getByText('Yesterday', { exact: true })).toBeVisible();
        await expect(chatOption(shell, YESTERDAY)).toBeVisible();
        await expect(groupOption(shell, kept.branch!)).toHaveCount(0);
        await grouping.getByRole('radio', { name: 'Group by worktree', exact: true }).click();
        await expect(grouping.getByRole('radio', { name: 'Group by worktree', exact: true })).toBeChecked();
        await expect(groupOption(shell, kept.branch!)).toBeVisible();
      });

      await test.step('Clean up on the merged worktree opens Delete worktree with Keep chosen; Delete its chats too removes the worktree, then its chats', async () => {
        const merged = groupOption(shell, landed.branch!);
        const cleanUp = merged.getByRole('button', { name: 'Clean up…', exact: true });
        await expect(cleanUp).toBeVisible({ timeout: 60_000 });
        await expect(merged).toHaveAccessibleName(new RegExp(`^${escapeRegExp(landed.branch!)}, merged into main, `));
        await cleanUp.click();
        const dialog = (await readyOverlay(app)).getByRole('alertdialog', { name: `Delete worktree ${landed.branch!}?` });
        await expect(dialog).toBeVisible();
        const keep = dialog.getByRole('radio', { name: 'Keep its chats as read-only history' });
        const deleteChats = dialog.getByRole('radio', { name: 'Delete its chats too' });
        await expect(keep).toBeChecked();
        await expect(deleteChats).not.toBeChecked();
        await deleteChats.click();
        await expect(deleteChats).toBeChecked();
        await expect(keep).not.toBeChecked();
        await dialog.getByRole('button', { name: 'Delete worktree', exact: true }).click();
        await expect(dialog).toBeHidden();
        await expect(merged).toHaveCount(0, { timeout: 60_000 });
        await expect(chatOption(shell, LANDED)).toHaveCount(0, { timeout: 30_000 });
        await expect.poll(() => fs.existsSync(landed.worktreeRoot), { timeout: 60_000 }).toBe(false);
        await expect(chatOption(shell, KEPT)).toBeVisible();
      });

      await test.step('two starred chats show as tabs in star order, and a drag puts the first after the second', async () => {
        const first = await chatIdOf(app, YESTERDAY);
        const second = await chatIdOf(app, KEPT);
        await clickRowAction(shell, first, 'star');
        await clickRowAction(shell, second, 'star');
        const strip = shell.getByRole('tablist', { name: 'Starred chats', exact: true });
        await expect(strip.getByRole('tab')).toHaveText([YESTERDAY, KEPT]);
        await dragAlongStrip(shell, strip.getByRole('tab', { name: YESTERDAY }), strip.getByRole('tab', { name: KEPT }), 'end');
        await expect(strip.getByRole('tab')).toHaveText([KEPT, YESTERDAY]);
        await expect.poll(async () => (await shellState(app)).starred.map((star) => star.id)).toEqual([second, first]);
        await expect(shell.getByTestId('starred-tab-announcement')).toContainText(`${YESTERDAY} moved to position 2 of 2`);
      });

      await test.step('Files refuses a new name that exists as it is typed; Enter creates a valid one, and Escape drops a name', async () => {
        // a project folder chat, so Files shows the project folder rather than a worktree
        await chatOption(shell, YESTERDAY).click();
        await expect(chatOption(shell, YESTERDAY)).toHaveAttribute('aria-selected', 'true');
        await expect.poll(async () => (await shownFolder(app))?.root.worktreeId ?? 'project folder').toBe('project folder');
        const files = await reachTool(app, shell, 'files');
        await growDock(shell);
        await clickSectionAction(shell, 'files-new-file');
        const name = files.getByLabel('New file name', { exact: true });
        const exists = files.getByText('A file or folder named a.ts already exists here.', { exact: true });
        await expect(name).toBeVisible();
        await name.fill('a.ts');
        await expect(exists).toBeVisible();
        await expect(name).toHaveAttribute('aria-invalid', 'true');
        await name.fill('pane.ts');
        await expect(exists).toBeHidden();
        await name.press('Enter');
        await expect.poll(() => fs.existsSync(path.join(repo.project, 'pane.ts'))).toBe(true);
        await expect(filesRow(shell, 'pane.ts')).toBeVisible();

        await clickSectionAction(shell, 'files-new-file');
        await expect(name).toBeVisible();
        await name.fill('dropped.ts');
        await name.press('Escape');
        await expect(name).toBeHidden();
        await expect(filesRow(shell, 'dropped.ts')).toHaveCount(0);
        expect(fs.existsSync(path.join(repo.project, 'dropped.ts'))).toBe(false);

        // leaving the box commits a valid name, as VS Code's explorer does
        await clickSectionAction(shell, 'files-new-file');
        await expect(name).toBeVisible();
        await name.fill('left.ts');
        await filesRow(shell, 'pane.ts').click();
        await expect(name).toBeHidden();
        await expect.poll(() => fs.existsSync(path.join(repo.project, 'left.ts'))).toBe(true);
        await expect(filesRow(shell, 'left.ts')).toBeVisible();
      });
    });
  });
}
