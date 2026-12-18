import { expect, test } from './support/fixtures';
import { seedStubModel } from './support/hermetic';
import { fitPaneRun, PANE_JOURNEY_RUNS, seedPaneRun } from './support/journeys';
import { startOpenAIStub } from './support/openai-stub';
import { readyOverlay } from './support/overlay';
import { openProjectChat } from './support/screenshots';
import { shellState } from './support/shell';
import { readyShell } from './support/shell-ui';
import { routeStripRuns, seedStrip, seedStripChats } from './support/starred-strip';

// The starred groups journeys S1 (strip), S2 (group editor) and S3 (menus), their steps as the design's screens/*.journey.spec.ts hold
// them, on the strip in the shell page and the editor and menus in the overlay page. docs/development.md, Journey specs, names
// the specs that cover what the design left untested.

for (const run of PANE_JOURNEY_RUNS) {
  test(`starred groups journeys S1, S2 and S3 at ${run.name}`, async ({ foreground: _foreground, home, launch }) => {
    test.setTimeout(300_000);
    const stub = await startOpenAIStub();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    try {
      seedStubModel(home, stub.baseUrl);
      seedPaneRun(home, run);
      const ids = seedStripChats(home);
      routeStripRuns(stub, home, held);
      const { app } = await launch();
      await openProjectChat(app, home.project);
      const shell = await readyShell(app);
      await seedStrip(app, shell, ids);
      await fitPaneRun(app, run);

      await test.step('S1: collapsing a group shows what its hidden chats are doing, the open chat stays beside its collapsed chip until another opens, and Space expands a group', async () => {
        await expect(shell.getByRole('tab', { name: 'Infra, group, 3 chats, 1 needs you', exact: true })).toBeVisible();
        await shell.getByRole('tab', { name: 'Unnamed amber group, group, 2 chats', exact: true }).click();
        await expect(shell.getByRole('tab', { name: 'Unnamed amber group, group, 2 chats, 1 running', exact: true })).toBeVisible();
        await shell.getByRole('tab', { name: 'Auth, group, 2 chats', exact: true }).click();
        await expect(shell.getByRole('tab', { name: 'OAuth scopes', exact: false })).toBeHidden();
        await expect(shell.getByRole('tab', { name: 'Auth, group, 2 chats, 1 needs you', exact: true })).toBeVisible();
        await expect(shell.getByRole('tab', { name: 'Fix token refresh', exact: true })).toBeVisible();
        await shell.getByRole('tab', { name: 'Release notes', exact: true }).click();
        await expect(shell.getByRole('tab', { name: 'Fix token refresh', exact: true })).toBeHidden();
        await shell.getByRole('tab', { name: 'Infra, group, 3 chats, 1 needs you', exact: true }).press('Space');
        await expect(shell.getByRole('tab', { name: 'Terraform state', exact: false })).toContainText('needs you');
        await expect(shell.getByRole('tab', { name: 'Infra, group, 3 chats', exact: true })).toBeVisible();
      });

      await test.step('S2: Add to new group opens the editor, whose name and swatch change the chip live, and Escape keeps the group', async () => {
        const overlay = await readyOverlay(app);
        await shell.getByRole('tab', { name: 'Release notes', exact: true }).click({ button: 'right' });
        await overlay.getByRole('menuitem', { name: 'Add to new group', exact: true }).click();
        await expect(overlay.getByLabel('Group name', { exact: true })).toHaveValue('');
        await overlay.getByLabel('Group name', { exact: true }).fill('Release');
        await expect(shell.getByRole('tab', { name: 'Release, group, 1 chat', exact: true })).toBeVisible();
        await overlay.getByRole('radio', { name: 'Green', exact: true }).click();
        await expect(overlay.getByRole('radio', { name: 'Green', exact: true })).toHaveAttribute('aria-checked', 'true');
        const releaseColor = async (): Promise<string | undefined> => (await shellState(app)).starredGroups.find((group) => group.name === 'Release')?.color;
        await expect.poll(releaseColor).toBe('success');
        await overlay.getByLabel('Group name', { exact: true }).press('Escape');
        await expect(overlay.getByRole('dialog', { name: 'Edit group', exact: true })).toBeHidden();
        await expect(shell.getByRole('tab', { name: 'Release, group, 1 chat', exact: true })).toBeVisible();
        await expect.poll(releaseColor).toBe('success');
      });

      await test.step('S3: the group menu\'s Edit group… opens the editor on the group\'s name, and Escape closes it', async () => {
        const overlay = await readyOverlay(app);
        await shell.getByRole('tab', { name: 'Infra, group, 3 chats', exact: true }).click({ button: 'right' });
        await expect(overlay.getByRole('menuitem', { name: 'Edit group…', exact: false })).toBeVisible();
        await overlay.getByRole('menuitem', { name: 'Edit group…', exact: false }).click();
        await expect(overlay.getByRole('dialog', { name: 'Edit group', exact: true })).toBeVisible();
        await expect(overlay.getByLabel('Group name', { exact: true })).toHaveValue('Infra');
        await overlay.getByLabel('Group name', { exact: true }).press('Escape');
        await expect(overlay.getByRole('dialog', { name: 'Edit group', exact: true })).toBeHidden();
      });
    } finally {
      release();
      await stub.close();
    }
  });
}
