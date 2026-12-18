import { chatById, expect, test } from '../support/fixtures';
import { seedStubModel } from '../support/hermetic';
import { fitChatPane, seedStoredChat } from '../support/journeys';
import { startOpenAIStub } from '../support/openai-stub';
import { DRAFT_HOOKS, DRAFT_TEXT, flushDrafts, seedDocsServer, seedRestoredAttachments } from '../support/restored-draft';
import { openProjectChat, rest, shot, showShellTheme, THEMES, windowShot } from '../support/screenshots';
import { shellState } from '../support/shell';
import { chatList, clickChat, listChats, readyShell } from '../support/shell-ui';
import { chatInput, clickMenu } from '../support/ui';

// Review captures of S4 beside the design's screens: the restore notice over a full composer, and the Chats
// rows and starred tabs holding drafts, at the design's chat pane widths. Named drafts-<surface>-<px>-<theme>.
const WIDTHS = [480, 800, 1280] as const;
const HEIGHT = 900;
const NEW_DRAFT = 'Add retry to the upload worker so failed parts resume';

test('S4: the restore notice and the Chats rows and starred tabs with drafts at 480, 800 and 1280 px of chat pane', async ({ foreground: _foreground, home, launch }, testInfo) => {
  test.setTimeout(480_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    seedDocsServer(home);
    const now = Date.now();
    const perf = seedStoredChat(home, home.project, { title: 'Perf sweep', at: new Date(now - 4 * 60_000) });
    seedStoredChat(home, home.project, { title: 'Session store refactor', at: new Date(now - 3 * 60_000) });
    const oauth = seedStoredChat(home, home.project, { title: 'OAuth scopes', at: new Date(now - 2 * 60_000) });
    const fix = seedStoredChat(home, home.project, { title: 'Fix token refresh', at: new Date(now - 60_000) });
    {
      const { app, close } = await launch(DRAFT_HOOKS);
      const fresh = await openProjectChat(app, home.project);
      const freshId = (await shellState(app)).selected.chatId!;
      await chatInput(fresh).fill(NEW_DRAFT);
      const shell = await readyShell(app);
      for (const id of [freshId, fix, oauth, perf]) await shell.evaluate((chatId) => window.damoclesShell!.setStarred(chatId, true), id);
      for (const [id, text] of [[oauth, 'Which scopes does the refresh need?'], [fix, DRAFT_TEXT]] as const) {
        await clickChat(shell, id);
        await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(id);
        await chatInput(await chatById(app, id)).fill(text);
      }
      await expect.poll(async () => (await listChats(app)).chats.filter((chat) => chat.draft).length).toBe(3);
      await flushDrafts(app);
      await close();
    }
    seedRestoredAttachments(home, fix);

    const { app } = await launch(DRAFT_HOOKS);
    const shell = await readyShell(app);
    await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(fix);
    if ((await shellState(app)).layout.grid.visible.editor) await clickMenu(app, 'damocles.toggleEditor');
    await expect.poll(async () => (await shellState(app)).layout.grid.visible.editor).toBe(false);
    const page = await chatById(app, fix);
    const notice = page.getByTestId('restore-notice');
    await expect(notice).toBeVisible({ timeout: 30_000 });
    const strip = shell.getByTestId('starred-tabs');

    for (const theme of THEMES) {
      await showShellTheme(app, theme);
      await expect(page.locator('body')).toHaveAttribute('data-vscode-theme-kind', `vscode-${theme}`);
      for (const width of WIDTHS) {
        await fitChatPane(app, width, HEIGHT);
        await rest(shell);
        await windowShot(app, testInfo, `drafts-window-${width}-${theme}`);
        await shot(page, testInfo, `drafts-restore-notice-${width}-${theme}`, page.getByTestId('composer').locator('..'));
        await shot(shell, testInfo, `drafts-chat-rows-${width}-${theme}`, chatList(shell));
        await shot(shell, testInfo, `drafts-strip-${width}-${theme}`, strip);
      }
    }

    // The composer while a draft is read: a resume to a conversation main never binds holds the read open.
    const resuming = (id: string | null) => page.evaluate((next) => {
      type PiniaHost = { __vue_app__: { config: { globalProperties: { $pinia: { _s: Map<string, { setResumingSession(id: string | null): void }> } } } } };
      (document.querySelector('#app') as unknown as PiniaHost).__vue_app__.config.globalProperties.$pinia._s.get('session')!.setResumingSession(next);
    }, id);
    await fitChatPane(app, 800, HEIGHT);
    await resuming('drafts-screenshot-unbound');
    await expect(page.getByPlaceholder('Loading draft…')).toBeVisible();
    for (const theme of THEMES) {
      await showShellTheme(app, theme);
      await expect(page.locator('body')).toHaveAttribute('data-vscode-theme-kind', `vscode-${theme}`);
      await rest(shell);
      await shot(page, testInfo, `drafts-loading-800-${theme}`, page.getByTestId('composer').locator('..'));
    }
    await resuming(null);
    await expect(chatInput(page)).toHaveValue(DRAFT_TEXT, { timeout: 30_000 });
  } finally {
    await stub.close();
  }
});
