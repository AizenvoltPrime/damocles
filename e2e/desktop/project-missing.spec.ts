import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication } from '@playwright/test';
import { activeChat, chatById, expect, test } from './support/fixtures';
import { seedStubModel, type HermeticHome } from './support/hermetic';
import { startOpenAIStub } from './support/openai-stub';
import { readyOverlay } from './support/overlay';
import { recordedToasts, recordToasts, SHELL_URL, shellState } from './support/shell';
import { chatRow, projectRow, readyShell } from './support/shell-ui';
import { addProject, chatInput, sendAndAwaitEcho } from './support/ui';
import { scmSection } from './support/scm';
import { openTool } from './support/dock';

function savedSessionIds(home: HermeticHome): string[] {
  const file = path.join(home.userData, 'panels.json');
  if (!fs.existsSync(file)) return [];
  const { chats } = JSON.parse(fs.readFileSync(file, 'utf8')) as { chats: { state: { sessionId?: string } | null }[] };
  return chats.flatMap((chat) => (chat.state?.sessionId !== undefined ? [chat.state.sessionId] : []));
}

function savedPanelIds(home: HermeticHome): string[] {
  const file = path.join(home.userData, 'panels.json');
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { chats: { panelId: string }[] }).chats.map((chat) => chat.panelId) : [];
}

// The session ids the loaded chat pages show; a page that closes between listing and reading it shows none.
async function loadedSessionIds(app: ElectronApplication): Promise<string[]> {
  const ids: string[] = [];
  for (const page of app.windows().filter((p) => !p.isClosed() && p.url().includes('/panel/'))) {
    const saved = await page.evaluate(() => (window.damoclesBridge?.getState() as { sessionId?: string } | null | undefined)?.sessionId).catch(() => undefined);
    if (saved !== undefined) ids.push(saved);
  }
  return ids;
}

interface LookupHold {
  readonly reached: boolean;
  release(): void;
}
type HoldGlobals = typeof globalThis & {
  __damoclesE2e?: { holdChatLookup(): LookupHold };
  __e2eLookupHold?: LookupHold;
};

// The session ids of every chat view main holds, read from main's own web contents so no view is missed while Playwright
// attaches to it; undefined while one still loads.
async function viewSessionIds(app: ElectronApplication): Promise<(string | null)[] | undefined> {
  return app.evaluate(async ({ webContents }) => {
    const panels = webContents.getAllWebContents().filter((contents) => !contents.isDestroyed() && contents.getURL().includes('/panel/'));
    if (panels.some((contents) => contents.isLoading())) return undefined;
    return Promise.all(panels.map((contents) => contents.executeJavaScript('window.damoclesBridge?.getState()?.sessionId ?? null') as Promise<string | null>));
  });
}

// What main does when the window gains focus, without depending on the OS giving it focus.
async function focusWindow(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ app: electronApp, BrowserWindow }, shellUrl) => {
    electronApp.emit('browser-window-focus', {}, BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().startsWith(shellUrl)));
  }, SHELL_URL);
}

test('a project whose folder moved while the app was closed shows Folder not found, opens none of its chats, and opens its last chat once the folder is back', async ({ home, launch }) => {
  test.setTimeout(240_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    let desktop = await launch();
    let app = desktop.app;
    await expect(chatInput(await activeChat(app))).toBeVisible();
    await addProject(app, home.project, true);
    const projectKey = (await shellState(app)).projects.find((p) => p.fsPath === home.project)!.key;
    await sendAndAwaitEcho(await activeChat(app), 'a chat in the folder that moves');
    let sessionId: string | undefined;
    await expect.poll(async () => (sessionId = (await shellState(app)).selected.chatId)?.startsWith('new:')).toBe(false);
    await expect.poll(() => savedSessionIds(home)).toContain(sessionId);
    await desktop.close();

    const moved = `${home.project}-moved`;
    fs.renameSync(home.project, moved);
    desktop = await launch();
    app = desktop.app;
    await recordToasts(app);
    const shell = await readyShell(app);

    await expect.poll(async () => (await shellState(app)).projects.find((p) => p.key === projectKey)?.presence).toBe('missing');
    const header = shell.getByTestId('project-header');
    // the state word comes before the path, whose title is the whole path; the rail's avatar dims with the folder mark
    await expect(header.getByTestId('project-header-folder')).toHaveText('Folder not found');
    await expect(header.getByTestId('project-header-path')).toHaveAttribute('title', home.project);
    const avatar = projectRow(shell, projectKey);
    await expect(avatar).toHaveAttribute('data-absent', '');
    await expect(avatar).toHaveAttribute('aria-label', /, Folder not found$/);
    await expect(avatar.locator('[data-pip="folder"]')).toBeVisible();
    // the saved selection was the project: one card in the chat list's place, Locate… first, and one quiet line in the chat area
    await expect.poll(async () => (await shellState(app)).selected).toEqual({ projectKey });
    const card = shell.getByTestId('sidebar-split').getByTestId('project-locate');
    await expect(card.getByTestId('project-locate-title')).toContainText("Damocles can't find");
    await expect(card.getByTestId('project-locate-path')).toHaveText(home.project);
    await expect(card.getByRole('button').first()).toHaveAttribute('data-testid', 'project-locate-button');
    await expect(shell.getByTestId('absent-project')).toHaveText(/'s chats open again once its folder is back\.$/);
    await expect(shell.getByTestId('absent-project').getByRole('button')).toHaveCount(0);
    expect(await loadedSessionIds(app)).not.toContain(sessionId);
    expect(savedSessionIds(home)).toContain(sessionId);
    // Source control says the folder is not there, and offers neither Initialize Repository nor Clone
    await openTool(shell, 'scm');
    const scmState = scmSection(shell).getByTestId('scm-state');
    await expect(scmState).toHaveAttribute('data-state', 'absent');
    await expect(scmState).toContainText('Folder not found.');
    await expect(scmState.getByTestId('scm-state-action')).toHaveCount(0);
    await expect(scmState.getByTestId('scm-state-secondary')).toHaveCount(0);

    // the card stands in for its chat list; its chat, selected from elsewhere, shows the placeholder too and opens nothing
    await expect(chatRow(shell, sessionId!)).toHaveCount(0);
    await shell.evaluate((id) => window.damoclesShell!.selectChat(id), sessionId!);
    await expect(shell.getByTestId('absent-project')).toBeVisible();
    expect((await shellState(app)).chatViewShown).toBe(false);
    expect(await loadedSessionIds(app)).not.toContain(sessionId);
    expect((await recordedToasts(app)).filter((toast) => toast.severity === 'error')).toEqual([]);

    fs.renameSync(moved, home.project);
    await focusWindow(app);
    await expect.poll(async () => (await shellState(app)).projects.find((p) => p.key === projectKey)?.presence).toBeUndefined();
    await expect(header.getByTestId('project-header-folder')).toHaveCount(0);
    await expect(card).toHaveCount(0);
    await expect(avatar).not.toHaveAttribute('data-absent');
    await expect(scmState).toHaveAttribute('data-state', 'noRepository');
    await expect.poll(async () => (await shellState(app)).selected).toEqual({ projectKey, chatId: sessionId });
    await expect.poll(() => loadedSessionIds(app)).toContain(sessionId);
    await expect((await activeChat(app)).getByText('Echo: a chat in the folder that moves', { exact: true })).toBeVisible();
    expect((await recordedToasts(app)).filter((toast) => toast.severity === 'error')).toEqual([]);
  } finally {
    await stub.close();
  }
});

test('a chat selected while its folder is missing, whose saved chat reopens as the folder comes back before the select looks it up, opens in one view', async ({ home, launch }) => {
  test.setTimeout(240_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    let desktop = await launch();
    let app = desktop.app;
    await expect(chatInput(await activeChat(app))).toBeVisible();
    await addProject(app, home.project, true);
    const projectKey = (await shellState(app)).projects.find((p) => p.fsPath === home.project)!.key;
    await sendAndAwaitEcho(await activeChat(app), 'a chat selected while its folder comes back');
    let sessionId: string | undefined;
    await expect.poll(async () => (sessionId = (await shellState(app)).selected.chatId)?.startsWith('new:')).toBe(false);
    await expect.poll(() => savedSessionIds(home)).toContain(sessionId);
    await desktop.close();

    const moved = `${home.project}-moved`;
    fs.renameSync(home.project, moved);
    desktop = await launch({ env: { DAMOCLES_E2E_HOOKS: '1' } });
    app = desktop.app;
    const shell = await readyShell(app);
    await expect.poll(async () => (await shellState(app)).projects.find((p) => p.key === projectKey)?.presence).toBe('missing');
    expect(await loadedSessionIds(app)).not.toContain(sessionId);

    // the select finds no view of the chat and waits before its lookup
    await expect.poll(() => app.evaluate(() => (globalThis as HoldGlobals).__damoclesE2e !== undefined)).toBe(true);
    await app.evaluate(() => {
      const globals = globalThis as HoldGlobals;
      globals.__e2eLookupHold = globals.__damoclesE2e!.holdChatLookup();
    });
    const selecting = shell.evaluate((id) => window.damoclesShell!.selectChat(id), sessionId!);
    await expect.poll(() => app.evaluate(() => (globalThis as HoldGlobals).__e2eLookupHold!.reached)).toBe(true);

    // the folder comes back, and its skipped saved chat reopens in its own view
    fs.renameSync(moved, home.project);
    await focusWindow(app);
    await expect.poll(async () => (await shellState(app)).projects.find((p) => p.key === projectKey)?.presence).toBeUndefined();
    await expect.poll(() => loadedSessionIds(app)).toContain(sessionId);
    // its restore claimed the conversation, so the select's lease check finds it held
    await expect((await chatById(app, sessionId!)).getByText('Echo: a chat selected while its folder comes back', { exact: true })).toBeVisible();

    await app.evaluate(() => (globalThis as HoldGlobals).__e2eLookupHold!.release());
    expect(await selecting).toEqual({ ok: true });

    let ids: (string | null)[] | undefined;
    await expect.poll(async () => (ids = await viewSessionIds(app)) !== undefined).toBe(true);
    expect(ids!.filter((id) => id === sessionId), 'the chat views holding the conversation').toHaveLength(1);
  } finally {
    await stub.close();
  }
});

test('a project folder deleted while the app runs shows as missing on focus, and Remove project removes it', async ({ home, launch }) => {
  test.setTimeout(180_000);
  const doomed = path.join(path.dirname(home.project), 'doomed');
  fs.mkdirSync(doomed, { recursive: true });
  const { app } = await launch();
  await expect(chatInput(await activeChat(app))).toBeVisible();
  await addProject(app, home.project, true);
  await addProject(app, doomed, true);
  const state = await shellState(app);
  const doomedKey = state.projects.find((p) => p.fsPath === doomed)!.key;
  const keptKey = state.projects.find((p) => p.fsPath === home.project)!.key;
  const shell = await readyShell(app);
  await projectRow(shell, keptKey).click();
  await expect.poll(async () => (await shellState(app)).selected.projectKey).toBe(keptKey);

  fs.rmSync(doomed, { recursive: true, force: true, maxRetries: 10 });
  await focusWindow(app);
  await expect.poll(async () => (await shellState(app)).projects.find((p) => p.key === doomedKey)?.presence).toBe('missing');

  await projectRow(shell, doomedKey).click();
  await expect(shell.getByTestId('absent-project')).toBeVisible();
  await expect.poll(async () => (await shellState(app)).selected.projectKey).toBe(doomedKey);
  await shell.getByTestId('project-locate-remove').click();
  await expect.poll(async () => (await shellState(app)).projects.map((p) => p.key)).toEqual([keptKey]);
  await expect.poll(async () => (await shellState(app)).selected.projectKey).toBe(keptKey);
});

// core watches nothing that tells it a folder went, so it hears it from main, checks the folder itself and runs no git there
test('Source control of a selected project whose folder is deleted while the app runs says the folder was not found', async ({ home, launch }) => {
  test.setTimeout(180_000);
  const doomed = path.join(path.dirname(home.project), 'doomed-scm');
  fs.mkdirSync(doomed, { recursive: true });
  const { app } = await launch();
  await expect(chatInput(await activeChat(app))).toBeVisible();
  await addProject(app, doomed, true);
  const doomedKey = (await shellState(app)).projects.find((p) => p.fsPath === doomed)!.key;
  const shell = await readyShell(app);
  await projectRow(shell, doomedKey).click();
  await expect.poll(async () => (await shellState(app)).selected.projectKey).toBe(doomedKey);
  await openTool(shell, 'scm');
  const scmState = scmSection(shell).getByTestId('scm-state');
  await expect(scmState).toHaveAttribute('data-state', 'noRepository', { timeout: 30_000 });

  fs.rmSync(doomed, { recursive: true, force: true, maxRetries: 10 });
  await focusWindow(app);
  await expect.poll(async () => (await shellState(app)).projects.find((p) => p.key === doomedKey)?.presence).toBe('missing');
  await expect(scmState).toHaveAttribute('data-state', 'absent', { timeout: 30_000 });
  await expect(scmState).toContainText('Folder not found.');
  await expect(scmState.getByTestId('scm-state-action')).toHaveCount(0);
});

test('Remove project of a missing folder asks about a kept chat holding its first prompt: Cancel keeps it saved, Remove Project drops it', async ({ home, launch }) => {
  test.setTimeout(180_000);
  let desktop = await launch();
  let app = desktop.app;
  await expect(chatInput(await activeChat(app))).toBeVisible();
  await addProject(app, home.project, true);
  const projectKey = (await shellState(app)).projects.find((p) => p.fsPath === home.project)!.key;
  await desktop.close();

  const panelId = 'held-while-missing';
  const file = path.join(home.userData, 'panels.json');
  const panels = JSON.parse(fs.readFileSync(file, 'utf8')) as { chats: unknown[] };
  const chat = { panelId, state: { workspaceFolderKey: projectKey }, pages: [], heldPrompt: [{ type: 'text', text: 'Held while the folder is gone' }] };
  fs.writeFileSync(file, JSON.stringify({ ...panels, chats: [...panels.chats, chat] }));
  fs.renameSync(home.project, `${home.project}-moved`);
  desktop = await launch();
  app = desktop.app;
  await expect.poll(async () => (await shellState(app)).projects.find((p) => p.key === projectKey)?.presence).toBe('missing');
  const shell = await readyShell(app);
  const overlay = await readyOverlay(app);
  const question = overlay.getByTestId('overlay-message');
  const removeProject = () => shell.evaluate((key) => window.damoclesShell!.removeProject(key), projectKey);

  const cancelled = removeProject();
  await expect(question).toContainText('has a chat whose first message is waiting for its worktree. Do you want to remove the project?');
  await expect(question.getByTestId('overlay-message-preview')).toHaveText('Held while the folder is gone');
  await question.getByTestId('overlay-message-cancel').click();
  expect(await cancelled).toEqual({ ok: true, removed: false });
  expect((await shellState(app)).projects.some((p) => p.key === projectKey)).toBe(true);
  expect(savedPanelIds(home)).toContain(panelId);

  const confirmed = removeProject();
  await question.getByTestId('overlay-message-action-0').click();
  expect(await confirmed).toEqual({ ok: true, removed: true });
  expect((await shellState(app)).projects.some((p) => p.key === projectKey)).toBe(false);
  await expect.poll(() => savedPanelIds(home)).not.toContain(panelId);
});
