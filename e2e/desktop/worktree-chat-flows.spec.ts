import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { writeAsar } from '../../scripts/asar-archive.ts';
import { SHELL_CHANNELS } from '../../src/desktop/preload/shell-channels';
import { appHolders, holdInvoke } from './support/app';
import { ARCHIVE } from './support/asar';
import { describeLeftovers } from './support/file-holders';
import { activeChat, expect, nextChat, panelIdOf, selectChatPage, test } from './support/fixtures';
import { git, initRepo } from './support/git';
import { chatRequests } from './support/openai-stub';
import { menuItem, readyOverlay } from './support/overlay';
import { answerToast, overlayPage, popupPage, popupToasts, pressKeys, PRIMARY, recordedToasts, recordToasts, shellPage, shellState } from './support/shell';
import { openProjectChat } from './support/screenshots';
import { codeEditor, editorTab, filesRow, openInEditor, quickPick, untilCoreWatchLive, untilWatchLive } from './support/editor';
import { forgeEnv, inAccounts, startStubOnTestCa, tokenSignIn } from './support/forge';
import { setContentSize } from './support/settings';
import { scmSection } from './support/scm';
import { openTool } from './support/dock';
import { activeTerminal, openTerminal, runInTerminal } from './support/terminal';
import { addProject, chatInput, clickMenu, hostMessages, postFromWebview, recordHostMessages } from './support/ui';
import { holdFile, registryRecords, worktreeRepo, worktreesRoot, type RegistryRecord } from './support/worktree-repo';
import type { HermeticHome } from './support/hermetic';
import { chatRow as chatRowOf, clickSectionAction, listChats, projectKeyOf } from './support/shell-ui';
import { chatRow, closeNewMenu, deleteDialog, edit, filesChip, groupHeader, HELD_SETUP, liveRecords, openNewMenu, openRowWorktreeMenu, optIn, send, setupReview, shownFolder, withStub } from './support/worktree-chat';
import { submenuItem } from './support/scm';

// Worktree chats past the first send (plan slice 12a): MCP in a worktree chat, the held prompt, Delete
// with a running terminal, Compare with Workspace, a restart, removing and re-adding the project, a chat worktree opened as a
// project beside its project's chats working there (a /clear there, removing the project), removing it while a first
// message waits, the palette's hand-off commands, the leftover report, a worktree removed in a terminal, Delete of a leftover
// or a watched worktree holding .asar archives, the .asar files a new worktree gets, and a worktree group's merged line.

const MCP_SERVER = path.join(import.meta.dirname, 'support', 'mcp-stdio-server.cjs');
const windows = process.platform === 'win32';
// A shell with integration, so a terminal running a program asks before it is killed.
const INTEGRATED = windows ? 'windows-powershell' : 'bash';
const SKIP_PERMISSIONS = { 'damocles.dangerouslySkipPermissions': true };
const messageDialog = (overlay: Page): Locator => overlay.getByTestId('overlay-message');
// the dot's spacing is layout, not text
const MERGED_INTO_MAIN = /^Merged into main\s*·\s*Clean up…$/;
const mergedLine = (shell: Page, worktreeId: string): Locator => groupHeader(shell, worktreeId).getByTestId('chat-group-merged');

/** Commits `file` with `text` in `folder`, a worktree or the project folder. */
async function commitFile(h: HermeticHome, folder: string, file: string, text: string, message: string): Promise<void> {
  fs.writeFileSync(path.join(folder, file), text);
  await git(h, folder, 'add', '-A');
  await git(h, folder, 'commit', '-q', '-m', message);
}

// The one session file of `sessionId` under pi's agent folder, and its text.
function sessionFileOf(h: HermeticHome, sessionId: string): string {
  const found = (fs.readdirSync(h.agentDir, { recursive: true }) as string[]).filter((entry) => entry.endsWith(`_${sessionId}.jsonl`));
  expect(found).toHaveLength(1);
  return path.join(h.agentDir, found[0]!);
}
const sessionText = (h: HermeticHome, sessionId: string): string => fs.readFileSync(sessionFileOf(h, sessionId), 'utf8');

async function turn(tab: Page, text: string, done: string): Promise<void> {
  await send(tab, text);
  await expect(tab.getByText(done)).toBeVisible({ timeout: 60_000 });
}

/** Runs a palette command by id, as Ctrl+Shift+P, typing and a click do. */
async function runCommand(app: Parameters<typeof shellPage>[0], query: string, id: string): Promise<void> {
  const overlay = await overlayPage(app);
  await pressKeys(app, '/shell/', 'P', [PRIMARY, 'shift']);
  await expect(quickPick(overlay)).toBeVisible();
  await overlay.getByTestId('quick-pick-input').fill(`>${query}`);
  const item = overlay.locator(`[data-testid="quick-pick-item"][data-item-id="${id}"]`);
  await expect(item).toBeVisible();
  await item.click();
  await expect(quickPick(overlay)).toHaveCount(0);
}

test('a worktree chat connects the project\'s .mcp.json server and the user\'s, and the agent is offered their tools', async ({ foreground: _foreground, home, launch }) => {
  const server = { command: process.execPath, args: [MCP_SERVER] };
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'), { files: { 'a.ts': 'export const a = 1;\n', '.mcp.json': `${JSON.stringify({ mcpServers: { 'e2e-project': server } }, null, 2)}\n` } });
  fs.mkdirSync(home.damoclesDir, { recursive: true });
  fs.writeFileSync(path.join(home.damoclesDir, 'mcp.json'), JSON.stringify({ mcpServers: { 'e2e-user': server } }, null, 2));
  await withStub(home, {}, async (stub) => {
    stub.replies.push({ chunks: ['Worktree started'] }, { chunks: ['Tools listed'] });
    const { app } = await launch();
    await openProjectChat(app, repo.project);
    const tab = await optIn(app);
    await turn(tab, 'Start in the worktree', 'Worktree started');
    await expect(tab.getByTestId('chat-header-worktree')).toBeVisible();
    await recordHostMessages(tab);
    await expect.poll(async () => {
      await postFromWebview(tab, { type: 'requestMcpStatus' });
      const servers = ((await hostMessages(tab, 'mcpServerStatus')).at(-1)?.['servers'] as Array<{ name: string; status: string }> | undefined) ?? [];
      return ['e2e-project', 'e2e-user'].map((name) => servers.find((each) => each.name === name)?.status);
    }, { timeout: 60_000 }).toEqual(['connected', 'connected']);
    const before = chatRequests(stub).length;
    await turn(tab, 'List your tools', 'Tools listed');
    const body = JSON.stringify(chatRequests(stub).slice(before).map((request) => request.body));
    // tool names take the server's name with - as _
    expect(body).toContain('mcp__e2e_project__e2e_ping');
    expect(body).toContain('mcp__e2e_user__e2e_ping');
  });
});

test('the held first prompt: a second send comes back to the composer, a failed creation keeps it across leaving the chat, and a quit keeps it as the draft (rule 6)', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'), { setup: { setup: [HELD_SETUP] } });
  // the quit below ends the Setup task without asking
  await withStub(home, { 'damocles.desktop.terminal.confirmOnKill': 'never' }, async (stub) => {
    stub.replies.push({ chunks: ['First prompt answered'] });
    let desktop = await launch();
    await openProjectChat(desktop.app, repo.project);

    await test.step('a second send while the first waits for setup is returned, never dropped', async () => {
      const tab = await optIn(desktop.app);
      await send(tab, 'Held first prompt');
      const overlay = await readyOverlay(desktop.app);
      await setupReview(overlay).getByTestId('worktree-dialog-run').click();
      await expect(tab.getByTestId('worktree-status')).toHaveAttribute('data-phase', 'settingUp');
      await expect(tab.getByTestId('worktree-held-prompt').last()).toContainText('Held first prompt');
      await send(tab, 'Second prompt meanwhile');
      await expect(chatInput(tab)).toHaveValue('Second prompt meanwhile');
      expect(chatRequests(stub)).toHaveLength(0);
      fs.writeFileSync(path.join(repo.project, 'release'), '');
      await expect(tab.getByText('First prompt answered')).toBeVisible({ timeout: 60_000 });
      await expect(chatInput(tab)).toHaveValue('Second prompt meanwhile');
      fs.rmSync(path.join(repo.project, 'release'));
    });

    await test.step('a quit while setup holds the prompt keeps it as the chat\'s draft for the next start', async () => {
      const tab = await optIn(desktop.app);
      await send(tab, 'Kept across the quit');
      await expect(tab.getByTestId('worktree-status')).toHaveAttribute('data-phase', 'settingUp', { timeout: 60_000 });
      await expect(tab.getByTestId('worktree-held-prompt').last()).toContainText('Kept across the quit');
      await desktop.close();
      desktop = await launch();
      const again = await activeChat(desktop.app);
      await expect(chatInput(again)).toHaveValue('Kept across the quit', { timeout: 30_000 });
    });
  });
});

test('a failed creation keeps its held prompt after the chat is left and selected again (D30)', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  // A branch named like the prefix makes git refuse ax/<slug>.
  await git(home, repo.root, 'branch', 'ax');
  await withStub(home, { 'damocles.desktop.git.branchPrefix': 'ax/' }, async () => {
    const { app } = await launch();
    await openProjectChat(app, repo.project);
    const refused = await optIn(app);
    await send(refused, 'Prompt git refuses');
    await expect(refused.getByTestId('worktree-status')).toHaveAttribute('data-phase', 'createFailed', { timeout: 60_000 });
    const shell = await shellPage(app);
    const refusedId = (await shellState(app)).selected.chatId;
    // New Chat leaves this chat, which a held first prompt keeps from reuse
    await clickSectionAction(shell, 'new-chat');
    await expect.poll(async () => (await shellState(app)).selected.chatId).not.toBe(refusedId);
    await selectChatPage(app, refused);
    await expect(refused.getByTestId('worktree-status')).toHaveAttribute('data-phase', 'createFailed');
    await expect(refused.getByTestId('worktree-held-prompt').last()).toContainText('Prompt git refuses');
  });
});

test('Delete with a program running in the worktree\'s terminal asks about the terminal; Cancel keeps everything, its chats included, then it removes the worktree and its chats (rule 14)', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  await withStub(home, { 'damocles.desktop.terminal.defaultProfile': INTEGRATED }, async (stub) => {
    stub.replies.push({ chunks: ['Worktree ready'] });
    const programFiles = process.env['ProgramFiles'];
    const { app } = await launch(windows && programFiles !== undefined ? { env: { ProgramFiles: programFiles } } : {});
    await openProjectChat(app, repo.project);
    const tab = await optIn(app);
    await turn(tab, 'Terminal in the worktree', 'Worktree ready');
    const [record] = liveRecords(home);
    const chatId = (await listChats(app)).chats.find((chat) => chat.title === 'Terminal in the worktree')!.id;
    const shell = await openTerminal(app);
    await expect(activeTerminal(shell)).toHaveAttribute('data-status', 'running');
    await runInTerminal(shell, 'node -e "setInterval(()=>{},1000)"');
    await expect.poll(async () => {
      const state = await shell.evaluate(() => window.damoclesShell!.terminal.getState());
      return state.terminals.some((terminal) => terminal.running === 'node -e "setInterval(()=>{},1000)"');
    }, { timeout: 30_000 }).toBe(true);

    const deleteFromRow = async (): Promise<Page> => {
      const overlay = await openRowWorktreeMenu(app, chatRow(shell, 'Terminal in the worktree'));
      await submenuItem(overlay, 'worktree:delete').click();
      const dialog = deleteDialog(overlay);
      await dialog.getByTestId('worktree-dialog-delete-chats').click();
      await dialog.getByTestId('worktree-dialog-delete').click();
      await expect(messageDialog(overlay)).toContainText('Do you want to terminate the active terminal session?');
      return overlay;
    };
    const cancelled = await deleteFromRow();
    await cancelled.getByTestId('overlay-message-cancel').click();
    await expect(messageDialog(cancelled)).toHaveCount(0);
    expect(fs.existsSync(record!.worktreeRoot)).toBe(true);
    expect(liveRecords(home).map((each) => each.id)).toEqual([record!.id]);
    // a removal the user cancelled deletes no chat, though the dialog said to
    expect((await listChats(app)).chats.map((chat) => chat.id)).toContain(chatId);

    const confirmed = await deleteFromRow();
    await confirmed.getByTestId('overlay-message-action-0').click();
    await expect.poll(() => fs.existsSync(record!.worktreeRoot), { timeout: 60_000 }).toBe(false);
    await expect.poll(() => liveRecords(home)).toEqual([]);
    await expect.poll(async () => (await listChats(app)).chats.map((chat) => chat.id), { timeout: 30_000 }).not.toContain(chatId);
  });
});

test('Delete of a worktree a process outside Damocles holds open keeps it and its chats, and names its path; Retry after the process ends removes it, then its chats (D33)', async ({ foreground: _foreground, home, launch }) => {
  test.skip(!windows, 'only Windows refuses to remove a folder another process has open');
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  await withStub(home, SKIP_PERMISSIONS, async (stub) => {
    stub.replies.push({ chunks: ['Worktree ready'] });
    const { app } = await launch();
    await openProjectChat(app, repo.project);
    const tab = await optIn(app);
    await turn(tab, 'Held by another process', 'Worktree ready');
    const [record] = liveRecords(home);
    const holder = await holdFile(path.join(record!.workingFolder, 'a.ts'));
    try {
      await recordToasts(app);
      const shell = await shellPage(app);
      const chatId = (await listChats(app)).chats.find((chat) => chat.title === 'Held by another process')!.id;
      const overlay = await openRowWorktreeMenu(app, chatRow(shell, 'Held by another process'));
      await submenuItem(overlay, 'worktree:delete').click();
      const dialog = deleteDialog(overlay);
      await dialog.getByTestId('worktree-dialog-delete-chats').click();
      await dialog.getByTestId('worktree-dialog-delete').click();
      await expect.poll(async () => (await recordedToasts(app)).find((toast) => toast.message.includes(record!.worktreeRoot)), { timeout: 60_000 }).toBeDefined();
      const failure = (await recordedToasts(app)).find((toast) => toast.message.includes(record!.worktreeRoot))!;
      expect(failure).toMatchObject({ severity: 'error', actions: ['Retry'] });
      expect(liveRecords(home).map((each) => each.id)).toEqual([record!.id]);
      // a failed removal deletes no chat
      expect((await listChats(app)).chats.map((chat) => chat.id)).toContain(chatId);
      await holder.release();
      // git had deleted the folder's contents and its .git link; Retry finishes the remove with no second question, and
      // keeps the choice to delete its chats
      await answerToast(app, failure.id, 'Retry');
      await expect.poll(() => fs.existsSync(record!.worktreeRoot), { timeout: 60_000 }).toBe(false);
      await expect.poll(() => liveRecords(home)).toEqual([]);
      await expect.poll(async () => (await listChats(app)).chats.map((chat) => chat.id), { timeout: 30_000 }).not.toContain(chatId);
      await expect(chatRow(shell, 'Held by another process')).toHaveCount(0);
    } finally {
      await holder.release();
    }
  });
});

test('Delete of a leftover worktree holding .asar archives removes it (D33)', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  await withStub(home, SKIP_PERMISSIONS, async (stub) => {
    stub.replies.push({ chunks: ['Worktree ready'] });
    const { app } = await launch();
    await openProjectChat(app, repo.project);
    const tab = await optIn(app);
    await turn(tab, 'Leftover with archives', 'Worktree ready');
    // The turn's checkpoint runs git in the worktree after the reply shows.
    await expect(tab.getByTestId('user-message-rewind').first()).toBeVisible();
    const [record] = liveRecords(home);
    const wt = record!.worktreeRoot;
    fs.mkdirSync(path.join(wt, 'node_modules', 'electron', 'dist', 'resources'), { recursive: true });
    writeAsar(path.join(wt, 'app.asar'), ARCHIVE);
    writeAsar(path.join(wt, 'node_modules', 'electron', 'dist', 'resources', 'default_app.asar'), ARCHIVE);
    fs.rmSync(path.join(wt, '.git'));

    const shell = await shellPage(app);
    const overlay = await openRowWorktreeMenu(app, chatRow(shell, 'Leftover with archives'));
    await submenuItem(overlay, 'worktree:delete').click();
    await expect(messageDialog(overlay)).toContainText(`The folder of the worktree "${wt}" is no longer a git worktree. Delete it and everything in it?`);
    await messageDialog(overlay).getByTestId('overlay-message-action-0').click();
    await expect.poll(() => fs.existsSync(wt), { timeout: 60_000 }).toBe(false);
    await expect.poll(() => liveRecords(home)).toEqual([]);
    await expect(chatRow(shell, 'Leftover with archives').getByTestId('chat-worktree-line')).toHaveText('Worktree deleted', { timeout: 30_000 });
  });
});

test('Delete of a worktree whose folder holds an .asar the app watched removes it on the first try (D33)', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'), { files: { 'a.ts': 'export const a = 1;\n', '.gitignore': '*.asar\n' } });
  await withStub(home, SKIP_PERMISSIONS, async (stub) => {
    stub.replies.push({ chunks: ['Worktree ready'] });
    const { app } = await launch({ env: { DAMOCLES_E2E_HOOKS: '1' } });
    await openProjectChat(app, repo.project);
    const tab = await optIn(app);
    await turn(tab, 'Watched archive', 'Worktree ready');
    await expect(tab.getByTestId('user-message-rewind').first()).toBeVisible();
    const [record] = liveRecords(home);
    const wt = record!.worktreeRoot;
    const shell = await shellPage(app);
    await expect(filesChip(shell)).toHaveAttribute('data-shown', 'worktree');
    await expect(filesRow(shell, 'a.ts')).toBeVisible();
    await untilWatchLive(shell, home, record!.workingFolder);
    const archive = path.join(record!.workingFolder, 'app.asar');
    writeAsar(archive, ARCHIVE);
    await expect(filesRow(shell, 'app.asar')).toBeVisible();
    // A later file reported proves the watch handled the archive's creation: core's watch of this root, then main's Files watcher.
    // Neither proves work a listener defers past the event, such as source control's debounced refresh.
    await untilCoreWatchLive(app, record!.workingFolder);
    await untilWatchLive(shell, home, record!.workingFolder);
    expect(await appHolders(app, [archive])).toEqual([]);

    await recordToasts(app);
    const overlay = await openRowWorktreeMenu(app, chatRow(shell, 'Watched archive'));
    await submenuItem(overlay, 'worktree:delete').click();
    await deleteDialog(overlay).getByTestId('worktree-dialog-delete').click();
    let failure: string | undefined;
    await expect.poll(async () => {
      failure = (await recordedToasts(app)).find((toast) => toast.message.includes(wt))?.message;
      return failure !== undefined || !fs.existsSync(wt);
    }, { timeout: 60_000 }).toBe(true);
    if (failure !== undefined) throw new Error(`${failure}\n${describeLeftovers(wt)}`);
    await expect.poll(() => liveRecords(home)).toEqual([]);
    expect(registryRecords(home).find((each) => each.id === record!.id)?.deletedAt).toBeDefined();
  });
});

test('A new worktree gets the .asar files .worktreeinclude names and the untracked ones it brings, byte for byte (D32, D63)', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'), { worktreeInclude: 'vendor/**\n', ignored: { 'vendor/app.asar': 'replaced below' } });
  const included = path.join(repo.root, 'vendor', 'app.asar');
  const untracked = path.join(repo.root, 'inbox', 'new.asar');
  writeAsar(included, { ...ARCHIVE, 'included.txt': 'included' });
  fs.mkdirSync(path.dirname(untracked), { recursive: true });
  writeAsar(untracked, { ...ARCHIVE, 'untracked.txt': 'untracked' });
  await withStub(home, SKIP_PERMISSIONS, async (stub) => {
    stub.replies.push({ chunks: ['Worktree ready'] });
    const { app } = await launch();
    await openProjectChat(app, repo.project);
    const tab = await optIn(app, { bring: true });
    await turn(tab, 'Bring the archives', 'Worktree ready');
    // the turn's checkpoint reads the worktree's files after the reply shows, and its record shows the rewind
    await expect(tab.getByTestId('user-message-rewind').first()).toBeVisible();
    const [record] = liveRecords(home);
    const copies = [path.join(record!.worktreeRoot, 'vendor', 'app.asar'), path.join(record!.worktreeRoot, 'inbox', 'new.asar')];
    for (const [copy, source] of [[copies[0]!, included], [copies[1]!, untracked]] as const) {
      expect(fs.statSync(copy, { throwIfNoEntry: false })?.isFile(), copy).toBe(true);
      expect(fs.readFileSync(copy).equals(fs.readFileSync(source)), copy).toBe(true);
    }
    expect(await appHolders(app, [included, untracked, ...copies])).toEqual([]);
  });
});

test('Compare with Workspace on a worktree change opens the project folder\'s copy against the worktree\'s (B40)', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  await withStub(home, SKIP_PERMISSIONS, async (stub) => {
    stub.replies.push({ chunks: ['Worktree ready'] });
    const { app } = await launch();
    await openProjectChat(app, repo.project);
    const tab = await optIn(app);
    await turn(tab, 'Edit in the worktree', 'Worktree ready');
    const [record] = liveRecords(home);
    stub.replies.push(edit(path.join(record!.workingFolder, 'a.ts'), 'a = 1', 'a = 2'), { chunks: ['Raised a'] });
    await turn(tab, 'Raise a', 'Raised a');
    const shell = await shellPage(app);
    await openTool(shell, 'scm');
    const change = scmSection(shell).locator('[data-testid="scm-change"][data-path="a.ts"]');
    await expect(change).toBeVisible();
    await change.click({ button: 'right' });
    const overlay = await readyOverlay(app);
    await menuItem(overlay, 'compareWithWorkspace').click();
    await expect(editorTab(shell, 'a.ts (project folder) ↔ a.ts (worktree)')).toBeVisible();
  });
});

test('after a restart a worktree chat resumes in its worktree: the views follow it and its next Edit lands there', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  await withStub(home, SKIP_PERMISSIONS, async (stub) => {
    stub.replies.push({ chunks: ['Before the restart'] });
    let desktop = await launch();
    await openProjectChat(desktop.app, repo.project);
    const tab = await optIn(desktop.app);
    await turn(tab, 'Survive a restart', 'Before the restart');
    const [record] = liveRecords(home);
    await desktop.close();

    desktop = await launch();
    const shell = await shellPage(desktop.app);
    await chatRow(shell, 'Survive a restart').click();
    const resumed = await activeChat(desktop.app);
    await expect(resumed.getByText('Before the restart')).toBeVisible();
    await expect(resumed.getByTestId('chat-header-worktree')).toContainText(record!.branch!);
    await expect(filesChip(shell)).toHaveAttribute('data-shown', 'worktree');
    expect((await shownFolder(desktop.app))?.root.worktreeId).toBe(record!.id);
    stub.replies.push(edit(path.join(record!.workingFolder, 'a.ts'), 'a = 1', 'a = 3'), { chunks: ['Raised a third time'] });
    await turn(resumed, 'Raise a after the restart', 'Raised a third time');
    expect(fs.readFileSync(path.join(record!.workingFolder, 'a.ts'), 'utf8')).toBe('export const a = 3;\n');
    expect(fs.readFileSync(path.join(repo.project, 'a.ts'), 'utf8')).toBe('export const a = 1;\n');
  });
});

test('removing the project unloads its worktree chats and keeps their worktrees; adding it again lists them live (AD12)', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  await withStub(home, {}, async (stub) => {
    stub.replies.push({ chunks: ['Kept through the removal'] });
    const { app } = await launch();
    await openProjectChat(app, repo.project);
    const tab = await optIn(app);
    await turn(tab, 'Outlive the project', 'Kept through the removal');
    const [record] = liveRecords(home);
    const shell = await shellPage(app);
    const projectKey = (await shellState(app)).selected.projectKey!;
    expect(await shell.evaluate((key) => window.damoclesShell!.removeProject(key), projectKey)).toEqual({ ok: true, removed: true });
    await expect.poll(async () => (await shellState(app)).projects.some((project) => project.key === projectKey)).toBe(false);
    expect(liveRecords(home).map((each) => each.id)).toEqual([record!.id]);
    expect(fs.existsSync(record!.worktreeRoot)).toBe(true);

    await addProject(app, repo.project, true);
    await expect.poll(async () => (await shellState(app)).selected.projectKey).toBe(projectKey);
    await expect(chatRow(shell, 'Outlive the project')).toHaveAttribute('data-worktree', 'live');
    await chatRow(shell, 'Outlive the project').click();
    const again = await activeChat(app);
    await expect(again.getByTestId('chat-header-worktree')).toContainText(record!.branch!);
  });
});

// docs/invariants.md "Worktree chats", Ownership: a chat worktree open as a project lists only its own chats, which record no
// worktree entry, and its project keeps the chats of it working there, loaded and stored, while the folder is open.
test('a chat worktree opened as a project lists its own chats alone, and its project keeps its chats working there, loaded and stored (Ownership)', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  await withStub(home, {}, async (stub) => {
    stub.replies.push({ chunks: ['Working in the worktree'] }, { chunks: ['The worktree\'s own reply'] });
    const { app } = await launch();
    await openProjectChat(app, repo.project);
    const projectKey = (await shellState(app)).selected.projectKey!;
    const tab = await optIn(app);
    await turn(tab, 'In the worktree', 'Working in the worktree');
    const [record] = liveRecords(home);
    const worktreeChat = (await listChats(app, projectKey)).chats.find((chat) => chat.title === 'In the worktree')?.id;
    expect(worktreeChat).toBeDefined();
    const stored = async (key: string, title: string): Promise<string[]> => {
      const shell = await shellPage(app);
      const list = await shell.evaluate(async ([k, q]) => window.damoclesShell!.searchChats(k!, q!, (await window.damoclesShell!.getState()).revision), [key, title]);
      return (list?.chats ?? []).map((chat) => chat.id);
    };

    const known = [await activeChat(app)];
    await addProject(app, record!.workingFolder, true);
    const state = await shellState(app);
    const worktreeKey = state.selected.projectKey!;
    expect(worktreeKey).not.toBe(projectKey);
    expect(state.projects.find((project) => project.key === worktreeKey)?.name).toBe(path.basename(record!.workingFolder));
    const ownTab = await nextChat(app, known);
    await turn(ownTab, 'Own chat of the worktree', 'The worktree\'s own reply');
    const ownChat = (await listChats(app, worktreeKey)).chats.find((chat) => chat.title === 'Own chat of the worktree')?.id;
    expect(ownChat).toBeDefined();
    await expect.poll(async () => (await listChats(app, worktreeKey)).chats.map((chat) => [chat.id, chat.loaded])).toEqual([[ownChat, true]]);
    expect((await listChats(app, projectKey)).chats.filter((chat) => chat.id === worktreeChat).map((chat) => chat.loaded)).toEqual([true]);
    expect((await listChats(app, projectKey)).chats.map((chat) => chat.id)).not.toContain(ownChat);
    expect(await stored(projectKey, 'In the worktree')).toEqual([worktreeChat]);
    expect(await stored(worktreeKey, 'In the worktree')).toEqual([]);
    expect(await stored(worktreeKey, 'Own chat of the worktree')).toEqual([ownChat]);
    expect(await stored(projectKey, 'Own chat of the worktree')).toEqual([]);
    // the folder's own chat is no chat of the worktree: no worktree state, and its file records no worktree entry
    await expect(ownTab.getByTestId('chat-header-worktree')).toHaveCount(0);
    expect(sessionText(home, ownChat!)).not.toContain('damocles.worktree');

    expect(await (await shellPage(app)).evaluate((key) => window.damoclesShell!.removeProject(key), worktreeKey)).toEqual({ ok: true, removed: true });
    await expect.poll(async () => (await shellState(app)).projects.some((project) => project.key === worktreeKey)).toBe(false);
    expect((await listChats(app, projectKey)).chats.filter((chat) => chat.id === worktreeChat).map((chat) => chat.loaded)).toEqual([true]);
    expect(await stored(projectKey, 'Own chat of the worktree')).toEqual([]);
    await expect(tab.getByTestId('chat-header-worktree')).toContainText(record!.branch!);
  });
});

// A /clear of a chat working in its worktree makes the next file in the worktree's session directory (rule 1).
test('a chat of the project that cleared in its worktree lists under the project while the worktree is open as a project, and opens live there after a restart', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  await withStub(home, SKIP_PERMISSIONS, async (stub) => {
    stub.replies.push({ chunks: ['Before the clear'] }, { chunks: ['After the clear'] });
    let desktop = await launch();
    await openProjectChat(desktop.app, repo.project);
    const projectKey = (await shellState(desktop.app)).selected.projectKey!;
    const tab = await optIn(desktop.app);
    await turn(tab, 'Start in the worktree', 'Before the clear');
    const [record] = liveRecords(home);
    await postFromWebview(tab, { type: 'clearSession' });
    await expect(tab.getByText('Before the clear')).toHaveCount(0);
    await turn(tab, 'Cleared in the worktree', 'After the clear');
    const cleared = (await listChats(desktop.app, projectKey)).chats.find((chat) => chat.title === 'Cleared in the worktree')?.id;
    expect(cleared).toBeDefined();
    // pi names a folder's session directory by its path, which ends in the worktree's id
    expect(path.basename(path.dirname(sessionFileOf(home, cleared!)))).toContain(record!.id);

    await addProject(desktop.app, record!.workingFolder, true);
    const worktreeKey = (await shellState(desktop.app)).selected.projectKey!;
    await expect.poll(async () => (await listChats(desktop.app, projectKey)).chats.map((chat) => chat.id)).toContain(cleared);
    expect((await listChats(desktop.app, worktreeKey)).chats.map((chat) => chat.id)).not.toContain(cleared);
    await desktop.close();

    desktop = await launch();
    const shell = await shellPage(desktop.app);
    await expect.poll(async () => (await shellState(desktop.app)).projects.map((project) => project.key).sort()).toEqual([projectKey, worktreeKey].sort());
    await expect.poll(async () => (await listChats(desktop.app, worktreeKey)).chats.map((chat) => chat.id)).not.toContain(cleared);
    await shell.evaluate((key) => window.damoclesShell!.selectProject(key), projectKey);
    await chatRow(shell, 'Cleared in the worktree').click();
    const resumed = await activeChat(desktop.app);
    await expect(resumed.getByText('After the clear')).toBeVisible();
    await expect(resumed.getByTestId('chat-header-worktree')).toContainText(record!.branch!);
    stub.replies.push(edit(path.join(record!.workingFolder, 'a.ts'), 'a = 1', 'a = 4'), { chunks: ['Raised in the worktree'] });
    await turn(resumed, 'Raise a in the worktree', 'Raised in the worktree');
    expect(fs.readFileSync(path.join(record!.workingFolder, 'a.ts'), 'utf8')).toBe('export const a = 4;\n');
    expect(fs.readFileSync(path.join(repo.project, 'a.ts'), 'utf8')).toBe('export const a = 1;\n');
    expect((await listChats(desktop.app, projectKey)).chats.filter((chat) => chat.id === cleared).map((chat) => chat.loaded)).toEqual([true]);
    expect((await listChats(desktop.app, worktreeKey)).chats.map((chat) => chat.id)).not.toContain(cleared);
  });
});

test('Remove Project with its chat worktree open as a project closes the project\'s chats working there and keeps the worktree\'s own chat (Ownership)', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  await withStub(home, {}, async (stub) => {
    stub.replies.push({ chunks: ['Working in the worktree'] }, { chunks: ['The worktree\'s own reply'] });
    const { app } = await launch();
    await openProjectChat(app, repo.project);
    const projectKey = (await shellState(app)).selected.projectKey!;
    const tab = await optIn(app);
    await turn(tab, 'In the worktree', 'Working in the worktree');
    const [record] = liveRecords(home);
    const known = [await activeChat(app)];
    await addProject(app, record!.workingFolder, true);
    const worktreeKey = (await shellState(app)).selected.projectKey!;
    const ownTab = await nextChat(app, known);
    await turn(ownTab, 'Own chat of the worktree', 'The worktree\'s own reply');
    const savedChats = (): string[] => {
      const file = path.join(home.userData, 'panels.json');
      return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { chats: Array<{ panelId: string }> }).chats.map((chat) => chat.panelId) : [];
    };
    const [projects, own] = [panelIdOf(tab), panelIdOf(ownTab)];
    await expect.poll(savedChats).toEqual(expect.arrayContaining([projects, own]));

    expect(await (await shellPage(app)).evaluate((key) => window.damoclesShell!.removeProject(key), projectKey)).toEqual({ ok: true, removed: true });

    await expect.poll(async () => (await shellState(app)).projects.map((project) => project.key)).toEqual([worktreeKey]);
    await expect.poll(() => tab.isClosed()).toBe(true);
    await expect.poll(savedChats).not.toContain(projects);
    expect(savedChats()).toContain(own);
    await expect(ownTab.getByText('The worktree\'s own reply')).toBeVisible();
    // the folder's list reloads once the folder set changed
    await expect.poll(async () => (await listChats(app, worktreeKey)).chats.filter((chat) => chat.title === 'Own chat of the worktree').map((chat) => chat.loaded)).toEqual([true]);
    expect((await listChats(app, worktreeKey)).chats.map((chat) => chat.title)).not.toContain('In the worktree');
    expect(liveRecords(home).map((each) => each.id)).toEqual([record!.id]);
    expect(fs.existsSync(record!.worktreeRoot)).toBe(true);
  });
});

test('Remove Project while a chat\'s first message waits for its worktree asks first: Cancel keeps everything, Remove Project discards the worktree and removes the project (rule 6)', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'), { setup: { setup: [HELD_SETUP] } });
  await withStub(home, {}, async (stub) => {
    const { app } = await launch();
    await openProjectChat(app, repo.project);
    const tab = await optIn(app);
    await send(tab, 'Waiting for the worktree');
    const overlay = await readyOverlay(app);
    await setupReview(overlay).getByTestId('worktree-dialog-run').click();
    await expect(tab.getByTestId('worktree-status')).toHaveAttribute('data-phase', 'settingUp', { timeout: 60_000 });
    const [record] = liveRecords(home);
    const projectKey = (await shellState(app)).selected.projectKey!;
    const panelId = panelIdOf(tab);
    const shell = await shellPage(app);
    const removeProject = () => shell.evaluate((key) => window.damoclesShell!.removeProject(key), projectKey);
    const question = messageDialog(overlay);

    const cancelled = removeProject();
    await expect(question).toContainText('acme has a chat whose first message is waiting for its worktree. Do you want to remove the project?');
    await expect(question.getByTestId('overlay-message-preview')).toHaveText('Waiting for the worktree');
    // its own Setup terminal is part of the discard, so the question counts no terminal
    await expect(question).not.toContainText('terminal');
    await expect(question.getByTestId('overlay-message-cancel')).toBeFocused();
    await question.getByTestId('overlay-message-cancel').click();
    expect(await cancelled).toEqual({ ok: true, removed: false });
    await expect(question).toHaveCount(0);
    expect((await shellState(app)).projects.some((project) => project.key === projectKey)).toBe(true);
    await expect(tab.getByTestId('worktree-status')).toHaveAttribute('data-phase', 'settingUp');
    await expect(tab.getByTestId('worktree-held-prompt').last()).toContainText('Waiting for the worktree');
    expect(liveRecords(home).map((each) => each.id)).toEqual([record!.id]);
    expect(fs.existsSync(record!.worktreeRoot)).toBe(true);

    const confirmed = removeProject();
    await expect(question).toBeVisible();
    await question.getByTestId('overlay-message-action-0').click();
    expect(await confirmed).toEqual({ ok: true, removed: true });
    expect((await shellState(app)).projects.some((project) => project.key === projectKey)).toBe(false);
    expect(fs.existsSync(record!.worktreeRoot)).toBe(false);
    expect(registryRecords(home)).toEqual([]);
    expect(await git(home, repo.root, 'branch', '--list', record!.branch!)).toBe('');
    expect(chatRequests(stub)).toHaveLength(0);
    const savedChats = (): string[] => {
      const file = path.join(home.userData, 'panels.json');
      return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { chats: Array<{ panelId: string }> }).chats.map((chat) => chat.panelId) : [];
    };
    await expect.poll(savedChats).not.toContain(panelId);
  });
});

test('the palette\'s Hand Off to Worktree and Hand Off to Project Folder move the selected chat (D61)', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  await withStub(home, SKIP_PERMISSIONS, async (stub) => {
    const { app } = await launch();
    const tab = await openProjectChat(app, repo.project);
    stub.replies.push(edit(path.join(repo.project, 'a.ts'), 'a = 1', 'a = 2'), { chunks: ['Edited a'] });
    await turn(tab, 'Raise a', 'Edited a');
    const overlay = await readyOverlay(app);

    await runCommand(app, 'Hand Off to Worktree', 'damocles.chat.handOffToWorktree');
    const toWorktree = overlay.locator('[data-dialog="handOffConfirm"] [data-testid="worktree-dialog"]');
    await expect(toWorktree).toContainText('Move this chat to a worktree?');
    await toWorktree.getByTestId('worktree-dialog-move').click();
    await expect(tab.getByTestId('chat-header-worktree')).toBeVisible({ timeout: 60_000 });
    const [record] = liveRecords(home);
    expect(fs.readFileSync(path.join(record!.workingFolder, 'a.ts'), 'utf8')).toBe('export const a = 2;\n');

    await runCommand(app, 'Hand Off to Project Folder', 'damocles.chat.handOffToProjectFolder');
    const toProject = overlay.locator('[data-dialog="handOffConfirm"] [data-testid="worktree-dialog"]');
    await expect(toProject).toContainText('Move this chat to the project folder?');
    await toProject.getByTestId('worktree-dialog-move').click();
    await expect(tab.getByTestId('chat-header-worktree')).toHaveCount(0, { timeout: 60_000 });
    expect(fs.readFileSync(path.join(repo.project, 'a.ts'), 'utf8')).toBe('export const a = 2;\n');
  });
});

test('a folder under the worktrees root that no record owns is reported once at startup, and Review lists it with Reveal', async ({ home, launch }) => {
  const stray = path.join(worktreesRoot(home), 'acme', 'stray-chat');
  fs.mkdirSync(stray, { recursive: true });
  const { app } = await launch();
  const popup = await popupPage(app);
  const notice = popupToasts(popup).filter({ hasText: '1 leftover worktree' });
  await expect(notice).toHaveCount(1, { timeout: 60_000 });
  await notice.getByRole('button', { name: 'Review', exact: true }).click();
  const overlay = await overlayPage(app);
  const dialog = overlay.locator('[data-dialog="leftovers"] [data-testid="worktree-dialog"]');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('stray-chat');
  await expect(dialog.getByTestId('worktree-dialog-reveal')).toHaveCount(1);
  expect(fs.existsSync(stray)).toBe(true);
});

test('`git worktree remove` in a terminal on a chat worktree: Delete then succeeds, and the chat opens read-only', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  await withStub(home, { 'damocles.desktop.terminal.defaultProfile': windows ? 'cmd' : 'bash' }, async (stub) => {
    stub.replies.push({ chunks: ['Soon removed outside'] });
    const { app } = await launch();
    await openProjectChat(app, repo.project);
    const tab = await optIn(app);
    await turn(tab, 'Removed in a terminal', 'Soon removed outside');
    // The turn's checkpoint runs git in the worktree after the reply shows, and Windows refuses to remove a folder a process works in.
    await expect(tab.getByTestId('user-message-rewind').first()).toBeVisible();
    const [record] = liveRecords(home);
    const shell = await shellPage(app);
    // a terminal of the project folder: Windows refuses to remove a folder a shell has as its working directory
    const projectKey = (await shellState(app)).selected.projectKey!;
    await shell.evaluate((key) => window.damoclesShell!.terminal.create({ profileId: null, target: { project: key } }), projectKey);
    await clickMenu(app, 'damocles.toggleTerminal');
    await expect(activeTerminal(shell)).toHaveAttribute('data-status', 'running');
    await runInTerminal(shell, `git worktree remove --force "${record!.worktreeRoot}"`);
    await expect.poll(() => fs.existsSync(record!.worktreeRoot), { timeout: 60_000 }).toBe(false);

    const overlay = await openRowWorktreeMenu(app, chatRow(shell, 'Removed in a terminal'));
    await submenuItem(overlay, 'worktree:delete').click();
    await expect(chatRow(shell, 'Removed in a terminal').getByTestId('chat-worktree-line')).toHaveText('Worktree deleted', { timeout: 60_000 });
    expect(liveRecords(home)).toEqual([]);
    expect(await git(home, repo.root, 'worktree', 'list', '--porcelain')).not.toContain(path.basename(record!.worktreeRoot));
    await chatRow(shell, 'Removed in a terminal').click();
    const readOnly = await activeChat(app);
    await expect(readOnly.getByTestId('worktree-deleted')).toBeVisible();
    await expect(readOnly.getByTestId('composer')).toHaveCount(0);
  });
});

test('at a larger font in a 1000px window a worktree file\'s breadcrumbs end inside their bar: the folders fold into the ellipsis and the place gives way before the file name truncates', async ({ foreground: _foreground, home, launch }) => {
  const file = 'src/a folder with a long name/another long folder name/a-file-whose-name-is-long-enough-to-need-truncating.ts';
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'), { files: { 'a.ts': 'export const a = 1;\n', [file]: 'export const x = 1;\n' } });
  await withStub(home, SKIP_PERMISSIONS, async (stub) => {
    stub.replies.push({ chunks: ['Ready'] });
    const { app } = await launch();
    await openProjectChat(app, repo.project);
    const tab = await optIn(app);
    await turn(tab, 'Get ready', 'Ready');
    const shell = await shellPage(app);
    await expect.poll(async () => (await shownFolder(app))?.root.worktreeId).toBeDefined();
    const worktreeKey = (await shownFolder(app))!.rootKey;
    // Main answers the shell's document loads only once the test lets it, so the open's focus request is still pending at the click.
    const releaseDocuments = await holdInvoke(app, SHELL_CHANNELS.editorGetDocument);
    expect((await openInEditor(app, { projectKey: worktreeKey, relativePath: file })).ok).toBe(true);
    await expect(shell.getByTestId('editor-breadcrumb-place')).toBeVisible();
    await setContentSize(app, 1000, 660);
    await shell.evaluate(() => document.documentElement.style.setProperty('--d-font-size', '16px'));
    await expect.poll(() => shell.evaluate(() => {
      const bar = document.querySelector('[data-testid="editor-breadcrumbs"]')!.getBoundingClientRect();
      const crumbs = [...document.querySelectorAll('[data-testid="editor-breadcrumbs"] [data-crumb]')];
      const file = crumbs.at(-1)!;
      const place = document.querySelector('[data-testid="editor-breadcrumb-place"]')!;
      return {
        fileInside: file.getBoundingClientRect().right <= bar.right,
        fileTruncated: file.scrollWidth > file.clientWidth,
        shown: crumbs.map((crumb) => (crumb === file ? 'file' : crumb.textContent)),
        projectWhole: crumbs[0]!.scrollWidth <= crumbs[0]!.clientWidth,
        ellipsis: document.querySelector('[data-testid="editor-breadcrumbs"] [data-crumb-ellipsis] button')?.getAttribute('aria-label'),
        placeIconOnly: place.getBoundingClientRect().width <= place.querySelector('svg')!.getBoundingClientRect().width + 1,
      };
    })).toEqual({ fileInside: true, fileTruncated: true, shown: ['acme', 'file'], projectWhole: true, ellipsis: 'Hidden folders', placeIconOnly: true });
    const ellipsis = shell.locator('[data-testid="editor-breadcrumbs"] [data-crumb-ellipsis] button');
    const hiddenFolders = shell.locator('[data-reka-popper-content-wrapper] ol').first().locator('li');
    await ellipsis.click();
    await expect(hiddenFolders).toHaveText(['src', 'a folder with a long name', 'another long folder name']);
    await expect(codeEditor(shell)).not.toHaveAttribute('data-monaco-ready', 'true');
    // the open asked for the editor's focus; once it shows the file, focus the user's click moved meanwhile stays put
    await releaseDocuments();
    await expect(codeEditor(shell)).toHaveAttribute('data-monaco-ready', 'true');
    await expect(ellipsis).toBeFocused();
    await expect(hiddenFolders).toHaveText(['src', 'a folder with a long name', 'another long folder name']);
  });
});

/** A worktree chat of `project` after one turn, once no chat holds its worktree; resolves its registry record. */
async function settledWorktree(app: ElectronApplication, home: HermeticHome, project: string, title: string, opened?: () => Promise<void>): Promise<RegistryRecord> {
  await openProjectChat(app, project);
  await opened?.();
  const tab = await optIn(app);
  await turn(tab, title, 'Worktree ready');
  const [record] = liveRecords(home);
  await expect.poll(async () => (await listChats(app)).worktrees.find((group) => group.key === record!.id)?.finish?.busy, { timeout: 60_000 }).toBe(false);
  return record!;
}

test('a fresh worktree shows no merged line; after Merge into its group says "Merged into main · Clean up…", and Clean up opens Delete with its chats kept, its branch deleted and how it merged', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  await withStub(home, {}, async (stub) => {
    stub.replies.push({ chunks: ['Worktree ready'] });
    const { app } = await launch();
    const record = await settledWorktree(app, home, repo.project, 'Land this worktree');
    const shell = await shellPage(app);
    const chatId = (await listChats(app)).chats.find((chat) => chat.title === 'Land this worktree')!.id;
    // no commit of its own, though main contains its start: never merged
    await expect(groupHeader(shell, record.id)).toBeVisible();
    await expect(mergedLine(shell, record.id)).toHaveCount(0);
    expect((await listChats(app)).worktrees.find((group) => group.key === record.id)?.merged).toBeUndefined();

    await commitFile(home, record.workingFolder, 'b.ts', 'export const b = 1;\n', 'Add b');
    await recordToasts(app);
    const overlay = await openRowWorktreeMenu(app, chatRow(shell, 'Land this worktree'));
    await submenuItem(overlay, 'worktree:merge').click();
    await expect.poll(async () => (await recordedToasts(app)).map((toast) => toast.message), { timeout: 60_000 }).toContain(`Merged ${record.branch} into main.`);
    // a clean Merge keeps the worktree shown (D31) until its notice's Show project folder
    const merged = (await recordedToasts(app)).find((toast) => toast.message === `Merged ${record.branch} into main.`)!;
    expect(merged.actions).toEqual(['Show project folder']);
    expect((await shownFolder(app))?.root.worktreeId).toBe(record.id);
    await answerToast(app, merged.id, 'Show project folder');
    await expect.poll(async () => (await shownFolder(app))?.root.worktreeId ?? 'project folder').toBe('project folder');
    await expect(mergedLine(shell, record.id)).toHaveText(MERGED_INTO_MAIN, { timeout: 60_000 });
    await expect(mergedLine(shell, record.id)).toHaveAttribute('data-via', 'merge');
    await expect(mergedLine(shell, record.id)).toHaveAttribute('data-into', 'main');

    await groupHeader(shell, record.id).getByTestId('chat-group-clean-up').click();
    const dialog = deleteDialog(await readyOverlay(app));
    await expect(dialog).toContainText(`Delete worktree ${record.branch}?`);
    await expect(dialog.getByTestId('worktree-dialog-merged')).toHaveText('Merged into main');
    await expect(dialog.getByTestId('worktree-dialog-commits')).toHaveCount(0);
    await expect(dialog.getByTestId('worktree-dialog-delete-branch')).toHaveAttribute('aria-checked', 'true');
    await expect(dialog.getByTestId('worktree-dialog-keep-chats')).toHaveAttribute('aria-checked', 'true');
    await expect(dialog.getByTestId('worktree-dialog-delete-chats')).toHaveAttribute('aria-checked', 'false');
    await dialog.getByTestId('worktree-dialog-delete').click();
    await expect.poll(() => fs.existsSync(record.worktreeRoot), { timeout: 60_000 }).toBe(false);
    // the branch goes last, after the folder and the registry's mark (removeChatWorktree)
    await expect.poll(() => git(home, repo.root, 'branch', '--list', record.branch!)).toBe('');
    await expect(chatRow(shell, 'Land this worktree').getByTestId('chat-worktree-line')).toHaveText('Worktree deleted', { timeout: 30_000 });
    expect((await listChats(app)).chats.map((chat) => chat.id)).toContain(chatId);
  });
});

test('with no Git hosting account a squash merge in the project folder shows the worktree merged, the dialog says so and deletes its branch by default, and a commit added after it shows it unmerged', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  await withStub(home, {}, async (stub) => {
    stub.replies.push({ chunks: ['Worktree ready'] });
    const { app } = await launch();
    const record = await settledWorktree(app, home, repo.project, 'Squash this worktree');
    const shell = await shellPage(app);
    await openTool(shell, 'scm');
    await commitFile(home, record.workingFolder, 'b.ts', 'export const b = 1;\n', 'Add b');
    await commitFile(home, record.workingFolder, 'c.ts', 'export const c = 1;\n', 'Add c');
    await git(home, repo.root, 'merge', '--squash', record.branch!);
    await git(home, repo.root, 'commit', '-q', '-m', 'Squashed b and c');
    await expect(mergedLine(shell, record.id)).toHaveText(MERGED_INTO_MAIN, { timeout: 60_000 });
    await expect(mergedLine(shell, record.id)).toHaveAttribute('data-via', 'squash');

    // work the merge never saw still shows in the dialog
    fs.writeFileSync(path.join(record.workingFolder, 'notes.md'), 'not committed\n');
    await groupHeader(shell, record.id).getByTestId('chat-group-clean-up').click();
    const overlay = await readyOverlay(app);
    const dialog = deleteDialog(overlay);
    await expect(dialog.getByTestId('worktree-dialog-merged')).toHaveText('Merged into main (squash)');
    await expect(dialog.getByTestId('worktree-dialog-commits')).toHaveCount(0);
    await expect(dialog.getByTestId('worktree-dialog-files')).toContainText('notes.md');
    // the branch is no ancestor of main, yet its changes are all there
    await expect(dialog.getByTestId('worktree-dialog-delete-branch')).toHaveAttribute('aria-checked', 'true');
    await expect(dialog.getByTestId('worktree-dialog-keep-chats')).toHaveAttribute('aria-checked', 'true');
    await dialog.getByTestId('worktree-dialog-cancel').click();
    await expect(dialog).toHaveCount(0);

    await commitFile(home, record.workingFolder, 'd.ts', 'export const d = 1;\n', 'Add d after the squash');
    await expect(mergedLine(shell, record.id)).toHaveCount(0, { timeout: 60_000 });
    expect((await listChats(app)).worktrees.find((group) => group.key === record.id)?.merged).toBeUndefined();
    expect(fs.existsSync(record.worktreeRoot)).toBe(true);
  });
});

test('a project in a subfolder of its repository gets worktree chats once the user answers Yes to the parent repository question, and shows its worktree merged after a squash merge', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'mono'), { subfolder: 'packages/app', files: { 'packages/app/a.ts': 'export const a = 1;\n' } });
  await withStub(home, {}, async (stub) => {
    stub.replies.push({ chunks: ['Worktree ready'] });
    const { app } = await launch();
    await recordToasts(app);
    // D9: worktree chats use only the repository Source control opened, so a parent repository waits on the user's answer
    const record = await settledWorktree(app, home, repo.project, 'Squash this subfolder worktree', async () => {
      const parentQuestions = async () => (await recordedToasts(app)).filter((notice) => notice.message.includes('in the parent folders'));
      await expect.poll(async () => (await parentQuestions()).map((notice) => notice.actions), { timeout: 30_000 }).toEqual([['Yes', 'Always', 'Never']]);
      await answerToast(app, (await parentQuestions())[0]!.id, 'Yes');
    });
    expect(record.projectPath).toBe(repo.project);
    expect(record.repositoryRoot).toBe(repo.root);
    await commitFile(home, record.workingFolder, 'b.ts', 'export const b = 1;\n', 'Add b');
    await commitFile(home, record.workingFolder, 'c.ts', 'export const c = 1;\n', 'Add c');
    await git(home, repo.root, 'merge', '--squash', record.branch!);
    await git(home, repo.root, 'commit', '-q', '-m', 'Squashed b and c');
    await expect.poll(async () => (await listChats(app)).worktrees.find((group) => group.key === record.id)?.merged, { timeout: 60_000 }).toEqual({ into: 'main', via: 'squash' });
    const shell = await shellPage(app);
    await expect(mergedLine(shell, record.id)).toHaveText(MERGED_INTO_MAIN, { timeout: 60_000 });
    await expect(mergedLine(shell, record.id)).toHaveAttribute('data-via', 'squash');
  });
});

test('a project folder on a detached HEAD has no branch to be merged into, so its merged worktree shows no merged line until the branch is checked out again', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  await withStub(home, {}, async (stub) => {
    stub.replies.push({ chunks: ['Worktree ready'] });
    const { app } = await launch();
    const record = await settledWorktree(app, home, repo.project, 'Detach the project folder');
    const shell = await shellPage(app);
    await openTool(shell, 'scm');
    await commitFile(home, record.workingFolder, 'b.ts', 'export const b = 1;\n', 'Add b');
    await git(home, repo.root, 'merge', '--no-ff', '-m', 'Merge the worktree', record.branch!);
    await expect(mergedLine(shell, record.id)).toHaveText(MERGED_INTO_MAIN, { timeout: 60_000 });

    await git(home, repo.root, 'checkout', '-q', '--detach');
    await expect(mergedLine(shell, record.id)).toHaveCount(0, { timeout: 60_000 });
    expect((await listChats(app)).worktrees.find((group) => group.key === record.id)?.merged).toBeUndefined();
    await git(home, repo.root, 'checkout', '-q', 'main');
    await expect(mergedLine(shell, record.id)).toHaveText(MERGED_INTO_MAIN, { timeout: 60_000 });
  });
});

test('with a GitHub account a pull request merged on the server with the branch\'s tip shows the worktree merged though main was not pulled, and a commit added after it shows it unmerged', async ({ foreground: _foreground, home, launch }) => {
  const started = await startStubOnTestCa(home);
  const { stub } = started;
  try {
    const repo = await worktreeRepo(home, path.join(home.root, 'damocles'));
    await git(home, repo.root, 'remote', 'add', 'origin', `${stub.github.webUrl}/astefanopoulos/damocles.git`);
    await git(home, repo.root, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    await git(home, repo.root, 'branch', '--set-upstream-to', 'origin/main', 'main');
    await withStub(home, {}, async (openai) => {
      openai.replies.push({ chunks: ['Worktree ready'] });
      const { app } = await launch({ env: forgeEnv(started) });
      await inAccounts(app, (overlay) => tokenSignIn(overlay, 'github.com', 'ghp_stubAstefanopoulosRepo0000000001', 'astefanopoulos'));
      const record = await settledWorktree(app, home, repo.project, 'Merged on the server');
      const shell = await shellPage(app);
      await openTool(shell, 'scm');
      // the commit is made before the branch moves to it, so the server knows the pull request before the app asks
      const wt = record.workingFolder;
      fs.writeFileSync(path.join(wt, 'b.ts'), 'export const b = 1;\n');
      await git(home, wt, 'add', '-A');
      const parent = await git(home, wt, 'rev-parse', 'HEAD');
      const tip = await git(home, wt, 'commit-tree', await git(home, wt, 'write-tree'), '-p', parent, '-m', 'Add b');
      stub.github.history.branchChanges.push({ number: 12, state: 'merged', branch: record.branch!, headSha: tip, base: 'main' });
      await git(home, wt, 'update-ref', `refs/heads/${record.branch!}`, tip, parent);

      await expect(mergedLine(shell, record.id)).toHaveText(MERGED_INTO_MAIN, { timeout: 60_000 });
      await expect(mergedLine(shell, record.id)).toHaveAttribute('data-via', 'pullRequest');
      expect((await listChats(app)).worktrees.find((group) => group.key === record.id)?.merged).toEqual({ into: 'main', via: 'pullRequest', change: { kind: 'pullRequest', number: 12 } });
      expect(await git(home, repo.root, 'rev-parse', 'main')).toBe(parent);
      await groupHeader(shell, record.id).getByTestId('chat-group-clean-up').click();
      const dialog = deleteDialog(await readyOverlay(app));
      await expect(dialog.getByTestId('worktree-dialog-merged')).toHaveText('Merged into main through #12');
      await expect(dialog.getByTestId('worktree-dialog-delete-branch')).toHaveAttribute('aria-checked', 'true');
      await expect(dialog.getByTestId('worktree-dialog-keep-chats')).toHaveAttribute('aria-checked', 'true');
      await dialog.getByTestId('worktree-dialog-cancel').click();
      await expect(dialog).toHaveCount(0);

      const asked = stub.github.history.branchChangeRequests;
      await commitFile(home, wt, 'c.ts', 'export const c = 1;\n', 'Add c after the merge');
      await expect(mergedLine(shell, record.id)).toHaveCount(0, { timeout: 60_000 });
      await expect.poll(() => stub.github.history.branchChangeRequests).toBeGreaterThan(asked);
    });
  } finally {
    await stub.close();
  }
});

test('a worktree merged while its project is not selected and its Source control was never loaded shows merged once the project\'s chat list is shown', async ({ foreground: _foreground, home, launch }) => {
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  const other = path.join(home.root, 'other');
  await initRepo(home, other);
  await withStub(home, {}, async (stub) => {
    stub.replies.push({ chunks: ['Worktree ready'] });
    let desktop = await launch();
    const record = await settledWorktree(desktop.app, home, repo.project, 'Merged while away');
    const acme = (await shellState(desktop.app)).selected.projectKey!;
    await openProjectChat(desktop.app, other);
    const otherKey = (await shellState(desktop.app)).selected.projectKey!;
    await desktop.close();

    // a new launch on the other project: nothing loaded acme's Source control since
    desktop = await launch();
    await expect.poll(async () => (await shellState(desktop.app)).selected.projectKey, { timeout: 30_000 }).toBe(otherKey);
    await commitFile(home, record.workingFolder, 'b.ts', 'export const b = 1;\n', 'Add b');
    await git(home, repo.root, 'merge', '--no-ff', '-m', 'Merge the worktree', record.branch!);
    const shell = await shellPage(desktop.app);
    expect(await projectKeyOf(desktop.app, 'acme')).toBe(acme);
    await shell.evaluate((key) => window.damoclesShell!.selectProject(key), acme);
    await expect(mergedLine(shell, record.id)).toHaveText(MERGED_INTO_MAIN, { timeout: 60_000 });
  });
});

// A New menu worktree chat parks with its pending branch, which a relaunch keeps; a branch gone meanwhile is refused in
// the chat with its reason and the way to choose again.
test('a New chat in worktree chat parks and comes back with its pending branch after a relaunch, and shows why when that branch is gone', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(240_000);
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'), { branches: ['feature'] });
  await withStub(home, {}, async () => {
    let desktop = await launch();
    await openProjectChat(desktop.app, repo.project);
    const tab = await optIn(desktop.app, { start: 'refs/heads/feature' });
    await expect(tab.getByTestId('worktree-chip')).toContainText('feature');
    const chatId = (await shellState(desktop.app)).selected.chatId!;
    expect(chatId.startsWith('new:')).toBe(true);

    // another chat selected: the opt-in did no git work yet, so the chat parks with it
    const park = async (app: ElectronApplication): Promise<void> => {
      const shell = await shellPage(app);
      const known = [await activeChat(app)];
      await clickSectionAction(shell, 'new-chat');
      await nextChat(app, known);
      await expect.poll(async () => (await listChats(app)).chats.find((chat) => chat.id === chatId)?.loaded).toBe(false);
    };
    const select = async (app: ElectronApplication): Promise<Page> => {
      const shell = await shellPage(app);
      await expect(chatRowOf(shell, chatId)).toBeVisible();
      await chatRowOf(shell, chatId).click();
      await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(chatId);
      const page = await activeChat(app);
      await expect(chatInput(page)).toBeVisible();
      return page;
    };
    await park(desktop.app);
    await desktop.close();
    desktop = await launch();
    const back = await select(desktop.app);
    await expect(back.getByTestId('worktree-chip')).toContainText('feature');
    // nothing was created for it
    expect(liveRecords(home)).toEqual([]);

    await park(desktop.app);
    await desktop.close();
    await git(home, repo.root, 'branch', '-D', 'feature');
    desktop = await launch();
    const refused = await select(desktop.app);
    await expect(refused.getByText(/The worktree choice of this chat was not restored: The branch feature no longer exists\. To choose again, open New chat options and turn on Run in a new worktree\./)).toBeVisible();
    await expect(refused.getByTestId('worktree-chip')).toHaveCount(0);
    // the New menu still offers the choice
    const overlay = await openNewMenu(desktop.app);
    await expect(overlay.getByTestId('new-chat-menu-worktree')).toBeVisible();
    await closeNewMenu(overlay);
  });
});
