import { chatById, expect, test } from './support/fixtures';
import { seedStubModel } from './support/hermetic';
import { fitPaneRun, PANE_JOURNEY_RUNS, seedPaneRun, seedStoredChat } from './support/journeys';
import { startOpenAIStub } from './support/openai-stub';
import { DRAFT_HOOKS, DRAFT_TEXT, flushDrafts, seedDocsServer, seedRestoredAttachments } from './support/restored-draft';
import { openProjectChat } from './support/screenshots';
import { shellState } from './support/shell';
import { clickChat, listChats, readyShell } from './support/shell-ui';
import { chatInput } from './support/ui';

// The S4 drafts journey: a draft restored after a restart, its composer full, with the attachments core refused
// listed in the restore notice. Its steps are as the design's screens/S4-drafts.journey.spec.ts holds them; docs/development.md,
// Journey specs, names the specs that cover what the design left untested.

const CHECKED = { timeout: 30_000 };
// Core's own refusals, where the design shows placeholder reasons
const CAP_REFUSAL = 'A message holds at most 8 attachments. Remove one to attach another.';
const ARTIFACT_REFUSAL = 'The artifact Release checklist is gone, or this chat may not open it.';
const SERVER_RESTARTED = 'docs-server restarted after this was attached.';
// The app's names for the composer chips the design calls "npm test output" and "git diff output" (TerminalAttachmentChip)
const NPM_TEST_CHIP = 'Remove Terminal: npm test · 38 lines';
const GIT_DIFF_CHIP = 'Remove Terminal: git diff · 64 lines';

for (const run of PANE_JOURNEY_RUNS) {
  test(`drafts journey S4 at ${run.name}`, async ({ foreground: _foreground, home, launch }) => {
    test.setTimeout(240_000);
    const stub = await startOpenAIStub();
    try {
      seedStubModel(home, stub.baseUrl);
      seedPaneRun(home, run);
      seedDocsServer(home);
      const chatId = seedStoredChat(home, home.project, { title: 'Fix token refresh', at: new Date() });
      {
        const { app, close } = await launch(DRAFT_HOOKS);
        await openProjectChat(app, home.project);
        await clickChat(await readyShell(app), chatId);
        await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(chatId);
        await chatInput(await chatById(app, chatId)).fill(DRAFT_TEXT);
        await expect.poll(async () => (await listChats(app)).chats.find((chat) => chat.id === chatId)?.draft, CHECKED).toBe(true);
        await flushDrafts(app);
        await close();
      }
      seedRestoredAttachments(home, chatId);

      const { app } = await launch(DRAFT_HOOKS);
      await fitPaneRun(app, run);
      await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(chatId);
      const page = await chatById(app, chatId);
      await expect(chatInput(page)).toHaveValue(DRAFT_TEXT, CHECKED);
      const notice = page.getByTestId('restore-notice');
      await expect(notice).toBeVisible(CHECKED);
      await expect(notice.getByTestId('restore-notice-heading')).toHaveText('3 attachments could not be restored to this draft.');
      await expect(notice.getByText(SERVER_RESTARTED, { exact: true })).toBeVisible();
      await expect(notice.getByText(ARTIFACT_REFUSAL, { exact: true })).toBeVisible();
      await expect(notice.getByText(CAP_REFUSAL, { exact: true })).toBeVisible();

      await expect(page.getByRole('button', { name: 'Dismiss notice', exact: true })).toBeVisible();
      // Playwright clicks no aria-disabled control, which the design's runner did
      await page.getByRole('button', { name: 'Retry build #4182', exact: true }).click({ force: true });
      await expect(page.getByText('Remove an attachment from the message first.', { exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Retry build #4182', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Remove Release checklist', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Remove Release checklist', exact: true })).toBeHidden();
      await expect(page.getByText('8 of 8 attachments', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: NPM_TEST_CHIP, exact: true }).click();
      await expect(page.getByText('8 of 8 attachments', { exact: true })).toBeHidden();
      await page.getByRole('button', { name: 'Retry build #4182', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Retry build #4182', exact: true })).toBeHidden();
      await page.getByRole('button', { name: GIT_DIFF_CHIP, exact: true }).click();
      await expect(page.getByRole('button', { name: GIT_DIFF_CHIP, exact: true })).toBeHidden();
      await page.getByRole('button', { name: 'Re-attach auth-flow.md from docs-server', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Re-attach auth-flow.md from docs-server', exact: true })).toBeHidden();
      await expect(page.getByRole('button', { name: 'Remove auth-flow.md · docs-server', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Dismiss notice', exact: true })).toBeHidden();
    } finally {
      await stub.close();
    }
  });
}
