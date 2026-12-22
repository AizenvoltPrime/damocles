import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { activeChat, expect, nextChat, test } from './support/fixtures';
import { git } from './support/git';
import { DEFAULT_GRID_LAYOUT } from '../../src/desktop/preload/shell-channels';
import { readUserSettings, seedStubModel, writeUserSettings, type HermeticHome } from './support/hermetic';
import { chatRequests, startOpenAIStub } from './support/openai-stub';
import { onMainWindow, selectedProjectKey, shellState } from './support/shell';
import { addProject, chatInput, clickMenu, hostMessages, postFromWebview, recordHostMessages, sendAndAwaitEcho, settledBox } from './support/ui';
import { chatEntry, chatList, chatRow, clickChat, clickRowAction, clickSectionAction, listChats, projectKeyOf, projectRow, readyShell, renameInline, sectionAction } from './support/shell-ui';
import { answerConfirm, answerTagPicker, confirmDialog, focusedMenuItem, overlayMenu, overlayViewState, readyOverlay, tagPicker } from './support/overlay';
import { escapeRegExp, seedStoredChat } from './support/journeys';
import { showWholeStrip } from './support/starred-strip';

const TAG_COLORS = 'damocles.desktop.chats.tagColors';

type RewindItem = { messageId: string; content: string };

// A catalog model whose thinking can be turned off, so the per-chat override shows in panelThinkingUpdate.
const OTHER_MODEL = 'deepseek-flash';
// Core commits only a model it holds a credential for. pi reads this one from the environment, which Damocles' key sync
// leaves alone, where it would delete an auth.json entry no secret backs. Nothing reaches DeepSeek: no prompt runs on it.
const OTHER_MODEL_ENV = { DEEPSEEK_API_KEY: 'sk-e2e-deepseek-not-real' };
// AD8: idle chats kept loaded besides the selected and the active ones.
const IDLE_KEPT = 3;

const HOLD_CHAT_STATES = path.join(import.meta.dirname, 'support', 'hold-chat-states.cjs');

async function chatStates(app: ElectronApplication, call: 'hold' | 'held' | 'release'): Promise<number | undefined> {
  return app.evaluate((_electron, name) => (globalThis as unknown as { __e2eChatStates: Record<typeof name, () => number | undefined> }).__e2eChatStates[name](), call);
}

function sessionFiles(root: string, sessionId: string): string[] {
  return (fs.readdirSync(root, { recursive: true }) as string[])
    .filter((entry) => entry.endsWith(`_${sessionId}.jsonl`))
    .map((entry) => path.join(root, entry));
}

function sessionText(root: string, sessionId: string): string {
  const [file] = sessionFiles(root, sessionId);
  return file ? fs.readFileSync(file, 'utf8') : '';
}

// A layout with no dock and every tool section collapsed becomes a folded dock, so Chats is never cut to a row on the runners'
// 1024x768 screens, where the list scrolls a row away from the pointer that hovers it.
function seedSidebarWithRoomForChats(home: HermeticHome): void {
  fs.writeFileSync(path.join(home.userData, 'window-layout.json'), JSON.stringify({
    version: 2,
    sidebar: { sidebarVisible: true, sidebarWidth: 264, sections: { projects: { collapsed: false, size: 180 }, chats: { collapsed: false }, files: { collapsed: true, size: 230 }, scm: { collapsed: true, size: 300 }, graph: { collapsed: true, size: 190 } }, grid: DEFAULT_GRID_LAYOUT },
  }));
}

const selectedChatId = async (app: ElectronApplication): Promise<string | undefined> => (await shellState(app)).selected.chatId;

/**
 * Starts a chat from the sidebar's New button, sends one prompt and returns the chat's id once its session file exists.
 * An empty new chat that is already selected (adding a project opens one) takes the prompt instead of being left behind.
 */
async function newStoredChat(app: ElectronApplication, shell: Page, prompt: string): Promise<string> {
  const before = await selectedChatId(app);
  if (!before?.startsWith('new:')) {
    await clickSectionAction(shell, 'new-chat');
    await expect.poll(async () => {
      const id = await selectedChatId(app);
      return id !== before && id?.startsWith('new:');
    }).toBe(true);
  }
  const page = await activeChat(app);
  await expect(chatInput(page)).toBeVisible();
  await sendAndAwaitEcho(page, prompt);
  // The selection follows the chat to its session id once the first prompt writes the file.
  await expect.poll(async () => (await selectedChatId(app))?.startsWith('new:')).toBe(false);
  return (await selectedChatId(app))!;
}

async function openProject(app: ElectronApplication, dir: string): Promise<Page> {
  await expect(chatInput(await activeChat(app))).toBeVisible();
  await addProject(app, dir, true);
  await expect.poll(async () => (await shellState(app)).projects.some((p) => p.fsPath === dir)).toBe(true);
  const shell = await readyShell(app);
  await expect(chatList(shell).or(shell.getByTestId('chats-empty'))).toBeVisible();
  return shell;
}

async function loadedIds(app: ElectronApplication): Promise<string[]> {
  return (await listChats(app)).chats.filter((chat) => chat.loaded).map((chat) => chat.id);
}

test('chat retention: six stored chats keep at most the selected, the active and three idle chats loaded; a running chat stays loaded; an unloaded chat resumes with its history', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(300_000);
  const stub = await startOpenAIStub();
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  try {
    seedStubModel(home, stub.baseUrl);
    const { app } = await launch();
    const shell = await openProject(app, home.project);

    const ids: string[] = [];
    for (let i = 1; i <= 6; i++) ids.push(await newStoredChat(app, shell, `chat ${i}`));
    await expect.poll(async () => (await listChats(app)).chats.filter((chat) => ids.includes(chat.id)).length).toBe(6);

    // Selecting each in turn: every chat is idle, so at most the selected one and three more stay loaded.
    for (const id of ids) {
      await clickChat(shell, id);
      await expect.poll(() => selectedChatId(app)).toBe(id);
      await expect(chatRow(shell, id)).toHaveAttribute('aria-selected', 'true');
      await expect.poll(async () => (await loadedIds(app)).length).toBeLessThanOrEqual(1 + IDLE_KEPT);
      expect(await loadedIds(app)).toContain(id);
    }
    // The two least recently viewed chats were unloaded.
    await expect.poll(async () => (await chatEntry(app, ids[0]!))?.loaded).toBe(false);
    expect((await chatEntry(app, ids[1]!))?.loaded).toBe(false);

    // Reselecting an unloaded chat resumes it from its session file; a restored view lays out only once shown.
    await clickChat(shell, ids[0]!);
    await expect.poll(() => selectedChatId(app)).toBe(ids[0]);
    const first = await activeChat(app);
    await expect(first.getByText('Echo: chat 1', { exact: true })).toBeVisible();
    await expect.poll(async () => (await chatEntry(app, ids[0]!))?.loaded).toBe(true);

    // A running chat stays loaded through four other selections. The title request may take one held reply first.
    stub.replies.push({ chunks: ['Echo: ', 'long turn'], holdAfterFirst: held }, { chunks: ['Echo: ', 'long turn'], holdAfterFirst: held });
    await chatInput(first).fill('long turn');
    await chatInput(first).press('Enter');
    await expect.poll(async () => (await chatEntry(app, ids[0]!))?.status).toBe('running');
    await expect(chatRow(shell, ids[0]!)).toHaveAttribute('data-status', 'running');
    for (const id of ids.slice(1, 5)) {
      await clickChat(shell, id);
      await expect.poll(() => selectedChatId(app)).toBe(id);
      await expect.poll(async () => (await loadedIds(app)).length).toBeLessThanOrEqual(2 + IDLE_KEPT);
      expect((await chatEntry(app, ids[0]!))?.loaded).toBe(true);
    }
    release();
    await expect.poll(async () => (await chatEntry(app, ids[0]!))?.status).toBe('idle');
  } finally {
    release();
    await stub.close();
  }
});

test('sidebar edits: rename, tag and delete change the session files for loaded and unloaded chats; the chat menu opens in the overlay above the chat view', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(300_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    seedSidebarWithRoomForChats(home);
    const { app } = await launch();
    const shell = await openProject(app, home.project);
    const ids: string[] = [];
    for (let i = 1; i <= 5; i++) ids.push(await newStoredChat(app, shell, `edit ${i}`));
    const [unloaded, , , loaded, selected] = ids as [string, string, string, string, string];
    await expect.poll(async () => (await chatEntry(app, unloaded))?.loaded).toBe(false);
    expect((await chatEntry(app, loaded))?.loaded).toBe(true);

    // Right-click opens the overlay menu over the whole window, above the chat view, with keyboard focus in it.
    await chatRow(shell, loaded).click({ button: 'right' });
    const overlay = await readyOverlay(app);
    await expect(overlayMenu(overlay)).toBeVisible();
    const view = await overlayViewState(app);
    expect(view.topmost).toBe(true);
    expect(view.visible).toBe(true);
    expect(view.bounds).toEqual(view.content);
    expect(view.focused).toBe(true);
    await expect.poll(() => focusedMenuItem(overlay)).toBe('open');
    await overlay.keyboard.press('ArrowDown');
    await expect.poll(() => focusedMenuItem(overlay)).toBe('star');
    await overlay.keyboard.press('ArrowDown');
    await expect.poll(() => focusedMenuItem(overlay)).toBe('rename');
    await overlay.keyboard.press('End');
    await expect.poll(() => focusedMenuItem(overlay)).toBe('delete');
    await overlay.keyboard.press('ArrowUp');
    await expect.poll(() => focusedMenuItem(overlay)).toBe('tag');
    // Escape closes it, hides the overlay and gives focus back to the sidebar.
    await overlay.keyboard.press('Escape');
    await expect(overlayMenu(overlay)).toHaveCount(0);
    await expect.poll(async () => (await overlayViewState(app)).visible).toBe(false);
    await expect.poll(() => onMainWindow(app, ({ window: win }) => win.webContents.isFocused())).toBe(true);
    await expect(chatList(shell)).toBeFocused();

    // Rename a loaded chat inline and an unloaded one from the menu.
    await renameInline(shell, loaded, 'Renamed while loaded');
    await expect(chatRow(shell, loaded).getByTestId('chat-title')).toHaveText('Renamed while loaded');
    await expect.poll(() => sessionText(home.agentDir, loaded)).toContain('Renamed while loaded');
    await chatRow(shell, unloaded).click({ button: 'right' });
    await overlay.locator('[data-item-id="rename"]').click();
    const input = shell.getByTestId('chat-rename').getByRole('textbox');
    await input.fill('Renamed while unloaded');
    await input.press('Enter');
    await expect(chatRow(shell, unloaded).getByTestId('chat-title')).toHaveText('Renamed while unloaded');
    await expect.poll(() => sessionText(home.agentDir, unloaded)).toContain('Renamed while unloaded');
    expect((await chatEntry(app, unloaded))?.loaded).toBe(false);

    // Tag the selected chat through the tag picker, then filter by its chip.
    await clickRowAction(shell, selected, 'tag');
    await answerTagPicker(app, 'release');
    await expect(chatRow(shell, selected).getByTestId('chat-tag')).toHaveText('release');
    await expect.poll(() => sessionText(home.agentDir, selected)).toContain('release');
    await shell.locator('[data-testid="tag-chip"][data-tag="release"]').click();
    // the filter keeps the one chat and its group's header
    await expect(chatList(shell).locator('[data-chat-row][role="option"]')).toHaveCount(1);
    await expect(chatList(shell).getByTestId('chat-group')).toHaveCount(1);
    await shell.locator('[data-testid="tag-chip"][data-tag="release"]').click();

    // A color picked in the tag picker colors the tag's dot on the badge and the chip, and user settings keep only that pick.
    await clickRowAction(shell, selected, 'tag');
    const picker = tagPicker(await readyOverlay(app));
    await expect(picker.getByRole('radiogroup', { name: 'Color for every chat tagged “release”' })).toBeVisible();
    await picker.getByRole('radio', { name: 'Red' }).click();
    await picker.getByTestId('overlay-tag-save').click();
    await expect(chatRow(shell, selected).getByTestId('tag-dot')).toHaveAttribute('data-tag-color', 'danger');
    const chip = shell.locator('[data-testid="tag-chip"][data-tag="release"]');
    await expect(chip.getByTestId('tag-dot')).toHaveAttribute('data-tag-color', 'danger');
    await expect(chip).toHaveAccessibleName('release, 1 chat');
    await expect.poll(() => readUserSettings(home)[TAG_COLORS]).toEqual({ release: 'danger' });
    // Default color gives the tag back its own color, which user settings then leave out
    await clickRowAction(shell, selected, 'tag');
    const again = tagPicker(await readyOverlay(app));
    await again.getByRole('button', { name: 'Default color', exact: true }).click();
    await again.getByTestId('overlay-tag-save').click();
    await expect.poll(() => readUserSettings(home)[TAG_COLORS] ?? {}).toEqual({});
    await expect(chip.getByTestId('tag-dot')).not.toHaveAttribute('data-tag-color', 'danger');

    // Delete the loaded chat: the dialog names it, Cancel keeps it, Delete removes the row and the file.
    await clickRowAction(shell, loaded, 'delete');
    await expect(confirmDialog(overlay)).toContainText('Its conversation and checkpoints are deleted. This cannot be undone.');
    await expect(confirmDialog(overlay)).toContainText('Renamed while loaded');
    await answerConfirm(app, false);
    expect(sessionFiles(home.agentDir, loaded)).toHaveLength(1);
    await clickRowAction(shell, loaded, 'delete');
    await answerConfirm(app, true);
    await expect(chatRow(shell, loaded)).toHaveCount(0);
    await expect.poll(() => sessionFiles(home.agentDir, loaded)).toEqual([]);
    expect((await listChats(app)).chats.map((chat) => chat.id)).not.toContain(loaded);
  } finally {
    await stub.close();
  }
});

test('chat grouping: by worktree by default, chats outside a worktree under Project folder; Date is one click away and the choice survives a relaunch', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    {
      const { app, close } = await launch();
      const shell = await openProject(app, home.project);
      const id = await newStoredChat(app, shell, 'grouped chat');
      const pair = shell.getByTestId('chat-grouping');
      await expect(pair).toHaveAttribute('role', 'radiogroup');
      await expect(pair).toHaveAccessibleName('Group chats by');
      await expect(pair.locator('[data-mode="worktree"]')).toHaveAttribute('aria-checked', 'true');
      await expect(chatList(shell).locator('[data-testid="chat-group"][data-group-key="project"]')).toContainText('Project folder');
      expect((await chatEntry(app, id))?.groupKey).toBeUndefined();
      await pair.locator('[data-mode="date"]').click();
      await expect(chatList(shell).getByTestId('chat-group')).toHaveCount(0);
      await expect(chatList(shell)).toContainText('Today');
      await expect(chatRow(shell, id)).toBeVisible();
      await expect.poll(async () => (await shellState(app)).layout.chatGrouping).toBe('date');
      await close();
    }
    const { app, close } = await launch();
    const shell = await readyShell(app);
    await expect(shell.locator('[data-testid="chat-grouping-option"][data-mode="date"]')).toHaveAttribute('aria-checked', 'true');
    await expect(chatList(shell).getByTestId('chat-group')).toHaveCount(0);
    await close();
  } finally {
    await stub.close();
  }
});

test('stars: a star from the row, the row menu or the chat header shows in all three; the Starred tabs reorder by key and menu, keep their order across a relaunch, show in another project naming theirs, open there a chat no window loaded, and lose a deleted chat', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(300_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    seedSidebarWithRoomForChats(home);
    // a stored chat starred from its row and never opened, so no launch loads it
    const storedTitle = 'starred unopened';
    const stored = seedStoredChat(home, home.project, { title: storedTitle, at: new Date() });
    const starredIds = async (app: ElectronApplication): Promise<string[]> => (await shellState(app)).starred.map((star) => star.id);
    let ids: string[];
    {
      const { app, close } = await launch();
      const shell = await openProject(app, home.project);
      ids = [];
      for (let i = 1; i <= 3; i++) ids.push(await newStoredChat(app, shell, `star ${i}`));
      const [first, second, third] = ids as [string, string, string];
      const strip = shell.getByTestId('starred-tabs');
      await expect(strip).toHaveCount(0);

      // From the row's hover action: the row marks it, the strip shows it, and the open chat's header presses its star.
      await clickChat(shell, first);
      await clickRowAction(shell, first, 'star');
      await expect.poll(() => starredIds(app)).toEqual([first]);
      await expect(chatRow(shell, first).getByTestId('chat-star-mark')).toBeVisible();
      await expect(strip.locator(`[data-testid="starred-tab"][data-chat-id="${first}"]`)).toHaveAttribute('aria-selected', 'true');
      await expect((await activeChat(app)).getByTestId('chat-header-star')).toHaveAttribute('aria-pressed', 'true');

      // From the row menu, then from the chat header: each new star joins at the end.
      await chatRow(shell, second).click({ button: 'right' });
      const overlay = await readyOverlay(app);
      await overlay.locator('[data-item-id="star"]').click();
      await expect.poll(() => starredIds(app)).toEqual([first, second]);
      await clickChat(shell, third);
      const header = (await activeChat(app)).getByTestId('chat-header-star');
      await expect(header).toHaveAttribute('aria-pressed', 'false');
      await header.click();
      await expect.poll(() => starredIds(app)).toEqual([first, second, third]);
      await expect(header).toHaveAttribute('aria-pressed', 'true');
      await expect(chatRow(shell, third).getByTestId('chat-star-mark')).toBeVisible();

      // Ctrl+Shift+PageUp on a focused tab moves it, and the live region says where.
      const tab = (id: string) => strip.locator(`[data-testid="starred-tab"][data-chat-id="${id}"]`);
      await tab(third).focus();
      await shell.keyboard.press('Control+Shift+PageUp');
      await expect.poll(() => starredIds(app)).toEqual([first, third, second]);
      await expect(strip.getByTestId('starred-tab-announcement')).toContainText('moved to position 2 of 3');
      await expect(tab(third)).toBeFocused();

      // The tab menu's Move left. The key's reorder slides the tabs, and a right-click mid-slide opens the menu of whichever tab
      // the slide has under the pointer; Playwright's stable check can pass while the slide's start is still pending.
      await settledBox(tab(second));
      await tab(second).click({ button: 'right' });
      await (await readyOverlay(app)).locator('[data-item-id="moveLeft"]').click();
      await expect.poll(() => starredIds(app)).toEqual([first, second, third]);

      // A drag: as in Edge it opens the dragged tab's chat (third is open), and its neighbour slides into its slot to open the
      // gap it lands in, with no line drawn. The key puts it back after.
      await expect.poll(() => selectedChatId(app)).toBe(third);
      await showWholeStrip(app, shell);
      const firstBox = await settledBox(tab(first));
      const secondBox = await settledBox(tab(second));
      expect(secondBox.x - firstBox.x).toBeGreaterThan(firstBox.width / 2);
      const y = firstBox.y + firstBox.height / 2;
      await shell.mouse.move(firstBox.x + firstBox.width / 2, y);
      await shell.mouse.down();
      await shell.mouse.move(firstBox.x + firstBox.width / 2 + 8, y, { steps: 4 });
      await expect(tab(first)).toHaveAttribute('data-dragging', 'true');
      await expect.poll(() => selectedChatId(app)).toBe(first);
      await shell.mouse.move(secondBox.x + secondBox.width * 0.75, y, { steps: 12 });
      // within the px the raised tab's semibold title widened it by
      await expect.poll(async () => Math.abs((await settledBox(tab(second))).x - firstBox.x)).toBeLessThanOrEqual(3);
      await expect(tab(first).getByTestId('tab-contour')).toHaveCount(1);
      await shell.mouse.up();
      await expect.poll(() => starredIds(app)).toEqual([second, first, third]);
      await expect(strip.getByTestId('starred-tab-announcement')).toContainText('moved to position 2 of 3');
      await tab(first).focus();
      await shell.keyboard.press('Control+Shift+PageUp');
      await expect.poll(() => starredIds(app)).toEqual([first, second, third]);

      // A stored chat that was never opened, starred from its row.
      await clickRowAction(shell, stored, 'star');
      await expect.poll(() => starredIds(app)).toEqual([first, second, third, stored]);
      await close();
    }

    // The order is kept in chat-lists.json across a relaunch.
    const { app, close } = await launch();
    const shell = await readyShell(app);
    const [first, second, third] = ids as [string, string, string];
    await expect.poll(() => starredIds(app)).toEqual([first, second, third, stored]);
    await expect(shell.getByTestId('starred-tab')).toHaveCount(4);

    // The stars are every project's: another project shows them, naming their project, and a tab of a chat no window loaded
    // opens it in its own project.
    const projectName = path.basename(home.project);
    const starredProject = await projectKeyOf(app, projectName);
    const beta = path.join(path.dirname(home.project), 'beta');
    fs.mkdirSync(beta, { recursive: true });
    await openProject(app, beta);
    await expect.poll(async () => (await shellState(app)).selected.projectKey).not.toBe(starredProject);
    const storedTab = shell.locator(`[data-testid="starred-tab"][data-chat-id="${stored}"]`);
    await expect(shell.getByTestId('starred-tab')).toHaveCount(4);
    await expect(storedTab).toHaveAttribute('data-elsewhere', 'true');
    await expect(storedTab).toHaveAttribute('title', `${storedTitle}\n${projectName}`);
    await expect(storedTab).toHaveAccessibleName(storedTitle);
    await expect(storedTab).toHaveAccessibleDescription(projectName);
    await expect(storedTab.getByTestId('starred-tab-project')).toHaveText(projectName);
    await storedTab.click();
    await expect.poll(async () => (await shellState(app)).selected).toEqual({ projectKey: starredProject, chatId: stored });
    await expect(storedTab).not.toHaveAttribute('data-elsewhere', 'true');
    await expect(storedTab).toHaveAttribute('aria-selected', 'true');

    // × unstars; a deleted chat leaves the strip.
    await shell.locator(`[data-testid="starred-tab"][data-chat-id="${first}"]`).hover();
    await shell.locator(`[data-testid="starred-tab"][data-chat-id="${first}"] [data-testid="starred-tab-unstar"]`).click();
    await expect.poll(() => starredIds(app)).toEqual([second, third, stored]);
    await clickRowAction(shell, second, 'delete');
    await answerConfirm(app, true);
    await expect.poll(() => starredIds(app)).toEqual([third, stored]);
    await expect(shell.getByTestId('starred-tab')).toHaveCount(2);
    await close();
  } finally {
    await stub.close();
  }
});

test('stars follow every clear: /clear, New Session and a plan approval that clears the context keep a starred chat\'s tab slot, header star and draft, the conversation left goes unstarred, a resume moves nothing, a fresh new chat can be starred, and closing a starred new chat unstars it', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(300_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    seedSidebarWithRoomForChats(home);
    // stored chats no launch loads, so no clear reaches them
    const before = seedStoredChat(home, home.project, { title: 'starred before', at: new Date() });
    const after = seedStoredChat(home, home.project, { title: 'starred after', at: new Date() });
    const resumed = seedStoredChat(home, home.project, { title: 'resumed from history', at: new Date() });
    const starredIds = async (app: ElectronApplication): Promise<string[]> => (await shellState(app)).starred.map((star) => star.id);
    const starOf = async (app: ElectronApplication, id: string) => (await shellState(app)).starred.find((star) => star.id === id);
    const { app, close } = await launch({ require: HOLD_CHAT_STATES });
    const shell = await openProject(app, home.project);
    const strip = shell.getByTestId('starred-tabs');
    const tab = (id: string) => strip.locator(`[data-testid="starred-tab"][data-chat-id="${id}"]`);

    const first = await newStoredChat(app, shell, 'before the clear');
    await clickRowAction(shell, before, 'star');
    await expect.poll(() => starredIds(app)).toEqual([before]);
    let page = await activeChat(app);
    await page.getByTestId('chat-header-star').click();
    await clickRowAction(shell, after, 'star');
    await expect.poll(() => starredIds(app)).toEqual([before, first, after]);

    // /clear: the tab keeps its slot under the chat's new: id, named New chat, and the header star stays pressed.
    await postFromWebview(page, { type: 'clearSession' });
    await expect.poll(async () => (await selectedChatId(app))?.startsWith('new:')).toBe(true);
    const cleared = (await selectedChatId(app))!;
    await expect.poll(() => starredIds(app)).toEqual([before, cleared, after]);
    await expect(tab(cleared)).toContainText('New chat');
    await expect(tab(cleared)).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('chat-header-star')).toHaveAttribute('aria-pressed', 'true');
    await expect(chatRow(shell, first).getByTestId('chat-star-mark')).toHaveCount(0);

    // The first send gives the chat its session, which the star follows in place.
    await sendAndAwaitEcho(page, 'after the clear');
    await expect.poll(async () => (await selectedChatId(app))?.startsWith('new:')).toBe(false);
    const second = (await selectedChatId(app))!;
    expect(second).not.toBe(first);
    await expect.poll(() => starredIds(app)).toEqual([before, second, after]);

    // New Session: the star and the composer's draft follow the chat, though the page saves that it left the conversation only
    // after main moved them.
    await chatInput(page).fill('kept across New Session');
    await expect.poll(async () => (await starOf(app, second))?.draft).toBe(true);
    await chatStates(app, 'hold');
    await clickMenu(app, 'damocles.newSession');
    await expect.poll(() => chatStates(app, 'held')).toBeGreaterThan(0);
    await expect.poll(async () => (await selectedChatId(app))?.startsWith('new:')).toBe(true);
    await expect.poll(() => starredIds(app)).toEqual([before, cleared, after]);
    await chatStates(app, 'release');
    await expect.poll(() => starredIds(app)).toEqual([before, cleared, after]);
    await expect.poll(async () => (await starOf(app, cleared))?.draft).toBe(true);
    await expect(chatInput(page)).toHaveValue('kept across New Session');
    await expect(page.getByTestId('chat-header-star')).toHaveAttribute('aria-pressed', 'true');
    await chatInput(page).fill('');

    // A plan approved with Clear context & auto-accept is a clear too: the star lands on the continuation's session.
    await sendAndAwaitEcho(page, 'before the plan');
    await expect.poll(async () => (await selectedChatId(app))?.startsWith('new:')).toBe(false);
    const planned = (await selectedChatId(app))!;
    await expect.poll(() => starredIds(app)).toEqual([before, planned, after]);
    let sessionId: string | undefined;
    await expect.poll(async () => (sessionId = await page.evaluate(() => (window.damoclesBridge?.getState() as { sessionId?: string } | null | undefined)?.sessionId))).toBeDefined();
    const planFile = path.join(home.damoclesDir, 'plans', `plan-${crypto.createHash('sha256').update(sessionId!).digest('hex').slice(0, 8)}.md`);
    fs.mkdirSync(path.dirname(planFile), { recursive: true });
    fs.writeFileSync(planFile, '# Plan\n\n1. Ship it\n');
    // the title request would otherwise take a queued reply
    await expect.poll(() => chatRequests(stub).some((r) => JSON.stringify(r.body).includes('descriptive title') && JSON.stringify(r.body).includes('before the plan'))).toBe(true);
    stub.replies.push({ chunks: [], toolCalls: [{ name: 'EnterPlanMode', arguments: {} }] }, { chunks: [], toolCalls: [{ name: 'ExitPlanMode', arguments: {} }] });
    await chatInput(page).fill('plan the release');
    await chatInput(page).press('Enter');
    await expect(page.getByTestId('plan-ready-banner')).toBeVisible();
    await page.getByRole('button', { name: 'Clear context & auto-accept' }).click();
    await expect(page.getByText('Echo: Implement the following plan:', { exact: true })).toBeVisible();
    await expect.poll(async () => {
      const id = await selectedChatId(app);
      return id !== planned && !id?.startsWith('new:');
    }).toBe(true);
    const continued = (await selectedChatId(app))!;
    await expect.poll(() => starredIds(app)).toEqual([before, continued, after]);
    await expect(chatRow(shell, planned).getByTestId('chat-star-mark')).toHaveCount(0);

    // A resume to another conversation from the history moves no star.
    await postFromWebview(page, { type: 'resumeSession', sessionId: resumed });
    await expect.poll(() => selectedChatId(app)).toBe(resumed);
    await expect.poll(() => starredIds(app)).toEqual([before, continued, after]);
    await expect(page.getByTestId('chat-header-star')).toHaveAttribute('aria-pressed', 'false');

    // A fresh new chat stars from its header before its first message, and keeps the star once it is saved.
    const known = [page];
    await clickSectionAction(shell, 'new-chat');
    page = await nextChat(app, known);
    await expect(chatInput(page)).toBeVisible();
    const fresh = (await selectedChatId(app))!;
    expect(fresh.startsWith('new:')).toBe(true);
    await expect(page.getByTestId('chat-header-star')).toBeVisible();
    await page.getByTestId('chat-header-star').click();
    await expect.poll(() => starredIds(app)).toEqual([before, continued, after, fresh]);
    await sendAndAwaitEcho(page, 'starred before its first message');
    await expect.poll(async () => (await selectedChatId(app))?.startsWith('new:')).toBe(false);
    const saved = (await selectedChatId(app))!;
    await expect.poll(() => starredIds(app)).toEqual([before, continued, after, saved]);

    // Another new chat starred from its row, then closed with no question, as it holds nothing: its star goes with it.
    known.push(page);
    await clickSectionAction(shell, 'new-chat');
    page = await nextChat(app, known);
    await expect(chatInput(page)).toBeVisible();
    const closing = (await selectedChatId(app))!;
    await clickRowAction(shell, closing, 'star');
    await expect.poll(() => starredIds(app)).toEqual([before, continued, after, saved, closing]);
    await clickRowAction(shell, closing, 'delete');
    await expect(chatRow(shell, closing)).toHaveCount(0);
    expect((await overlayViewState(app)).visible).toBe(false);
    await expect.poll(() => starredIds(app)).toEqual([before, continued, after, saved]);
    await close();
  } finally {
    await stub.close();
  }
});

// A new chat starred before its first message is listed by its new:<panelId> id, which the launch's prune must keep.
test('a new chat starred before its first message keeps its star across a relaunch, open at the quit or parked', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(240_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    seedSidebarWithRoomForChats(home);
    const starredIds = async (app: ElectronApplication): Promise<string[]> => (await shellState(app)).starred.map((star) => star.id);
    let desktop = await launch();
    let app = desktop.app;
    let shell = await openProject(app, home.project);
    const stored = await newStoredChat(app, shell, 'kept stored');

    const known = [await activeChat(app)];
    const starNew = async (): Promise<string> => {
      await clickSectionAction(shell, 'new-chat');
      const page = await nextChat(app, known);
      known.push(page);
      await expect(chatInput(page)).toBeVisible();
      const id = (await selectedChatId(app))!;
      expect(id.startsWith('new:')).toBe(true);
      await page.getByTestId('chat-header-star').click();
      await expect(page.getByTestId('chat-header-star')).toHaveAttribute('aria-pressed', 'true');
      return id;
    };
    const parked = await starNew();
    const open = await starNew();
    expect(open).not.toBe(parked);
    await expect.poll(() => starredIds(app)).toEqual([parked, open]);
    // Leaving the first parks it; the second is open at the quit.
    await expect.poll(async () => (await chatEntry(app, parked))?.loaded).toBe(false);
    expect(await selectedChatId(app)).toBe(open);
    await desktop.close();

    desktop = await launch();
    app = desktop.app;
    shell = await readyShell(app);
    await expect(chatRow(shell, parked)).toBeVisible();
    await expect(chatRow(shell, open)).toBeVisible();
    expect((await chatEntry(app, parked))?.loaded).toBe(false);
    await expect.poll(() => selectedChatId(app)).toBe(open);
    await expect(chatInput(await activeChat(app))).toBeVisible();
    // the stored chat's row makes the list complete, so a prune that would drop the new chats' stars has run by now
    await expect(chatRow(shell, stored)).toBeVisible();
    await expect.poll(() => starredIds(app)).toEqual([parked, open]);
    const strip = shell.getByTestId('starred-tabs');
    await expect(strip.locator(`[data-testid="starred-tab"][data-chat-id="${parked}"]`)).toBeVisible();
    await expect(strip.locator(`[data-testid="starred-tab"][data-chat-id="${open}"]`)).toHaveAttribute('aria-selected', 'true');
    await expect((await activeChat(app)).getByTestId('chat-header-star')).toHaveAttribute('aria-pressed', 'true');
    // the parked chat comes back starred
    await clickChat(shell, parked);
    await expect.poll(() => selectedChatId(app)).toBe(parked);
    await expect((await activeChat(app)).getByTestId('chat-header-star')).toHaveAttribute('aria-pressed', 'true');
    expect(await starredIds(app)).toEqual([parked, open]);
    await desktop.close();
    expect(JSON.parse(fs.readFileSync(path.join(home.userData, 'chat-lists.json'), 'utf8')).starred.map((star: { chatId: string }) => star.chatId)).toEqual([parked, open]);
  } finally {
    await stub.close();
  }
});

test('tag colors: user settings give each tag its color, which its dot shows, and a hand-written value Damocles cannot use is ignored', async ({ home, launch }) => {
  writeUserSettings(home, { [TAG_COLORS]: { release: 'danger', review: '#00809a99', typo: 'purple', upper: '#00809A99', ' padded': 'info' } });
  seedStoredChat(home, home.project, { title: 'tagged chat', at: new Date(), tag: 'release' });
  const { app } = await launch();
  await expect.poll(async () => (await shellState(app)).tagColors).toEqual({ release: 'danger', review: '#00809a99' });
  const shell = await openProject(app, home.project);
  await expect(chatList(shell).getByRole('option', { name: /tagged chat/ }).getByTestId('tag-dot')).toHaveAttribute('data-tag-color', 'danger');
});

test('chats across projects: per-chat model and thinking, fork with replayed history, and a restart that restores projects, selection and conversation', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(240_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const beta = path.join(path.dirname(home.project), 'beta');
    fs.mkdirSync(beta, { recursive: true });

    let desktop = await launch({ env: OTHER_MODEL_ENV });
    let app = desktop.app;
    let shell = await openProject(app, home.project);
    const alphaId = await newStoredChat(app, shell, 'alpha one');
    const alpha = await activeChat(app);
    await sendAndAwaitEcho(alpha, 'alpha two');
    await openProject(app, beta);
    const betaId = await newStoredChat(app, shell, 'beta one');
    const betaChat = await activeChat(app);
    const state = await shellState(app);
    expect(state.projects.map((p) => p.name)).toEqual(['alpha', 'beta']);
    const betaKey = await selectedProjectKey(app);
    const alphaKey = state.projects.find((p) => p.name === 'alpha')!.key;

    // Per-chat model and thinking: changing them in beta's chat leaves alpha's chat untouched.
    await recordHostMessages(alpha);
    await recordHostMessages(betaChat);
    await postFromWebview(betaChat, { type: 'setActiveModel', model: OTHER_MODEL });
    await expect.poll(async () => (await hostMessages(betaChat, 'modelUpdate')).at(-1)?.['activeModel']).toBe(OTHER_MODEL);
    await postFromWebview(betaChat, { type: 'setPanelThinkingDisabled', disabled: true });
    await expect.poll(async () => (await hostMessages(betaChat, 'panelThinkingUpdate')).at(-1)?.['panel']).toMatchObject({ thinkingDisabled: true });
    expect(await hostMessages(alpha, 'modelUpdate')).toEqual([]);
    expect(await hostMessages(alpha, 'panelThinkingUpdate')).toEqual([]);

    // Selecting alpha shows its chats; fork at the second prompt opens a new selected chat with the first exchange replayed.
    await projectRow(shell, alphaKey).click();
    await expect.poll(async () => (await shellState(app)).selected).toEqual({ projectKey: alphaKey, chatId: alphaId });
    await expect.poll(async () => {
      await postFromWebview(alpha, { type: 'requestRewindHistory' });
      const latest = (await hostMessages(alpha, 'rewindHistory')).at(-1)?.['prompts'] as RewindItem[] | undefined;
      return (latest ?? []).map((p) => p.content);
    }).toContain('alpha two');
    const prompts = (await hostMessages(alpha, 'rewindHistory')).at(-1)!['prompts'] as RewindItem[];
    const second = prompts.find((p) => p.content === 'alpha two')!;
    await postFromWebview(alpha, { type: 'rewindToMessage', userMessageId: second.messageId, option: 'fork-conversation', promptContent: 'alpha two' });
    await expect.poll(async () => (await shellState(app)).selected.chatId).not.toBe(alphaId);
    const fork = await activeChat(app);
    await expect(fork.getByText('Echo: alpha one', { exact: true })).toBeVisible();
    await expect(chatInput(fork)).toHaveValue('alpha two');
    await expect(fork.getByText('Echo: alpha two', { exact: true })).toHaveCount(0);
    expect((await shellState(app)).selected.projectKey).toBe(alphaKey);

    // Select beta's chat, then restart: projects, the selection and the conversation come back.
    await projectRow(shell, betaKey).click();
    await expect.poll(async () => (await shellState(app)).selected).toEqual({ projectKey: betaKey, chatId: betaId });
    await desktop.close();
    desktop = await launch({ env: OTHER_MODEL_ENV });
    app = desktop.app;
    shell = await readyShell(app);
    await expect.poll(async () => (await shellState(app)).selected).toEqual({ projectKey: betaKey, chatId: betaId });
    expect((await shellState(app)).projects.map((p) => p.name)).toEqual(['alpha', 'beta']);
    await expect(chatRow(shell, betaId)).toHaveAttribute('aria-selected', 'true');
    await expect((await activeChat(app)).getByText('Echo: beta one', { exact: true })).toBeVisible();
    await projectRow(shell, alphaKey).click();
    await clickChat(shell, alphaId);
    await expect((await activeChat(app)).getByText('Echo: alpha two', { exact: true })).toBeVisible();
  } finally {
    await stub.close();
  }
});

test('the New button stays in place on hover, and enabled controls in the shell, the chat view and the overlay show the pointer cursor', async ({ foreground: _foreground, home, launch }) => {
  const { app } = await launch();
  const shell = await openProject(app, home.project);

  const newButton = await sectionAction(shell, 'new-chat');
  const before = await newButton.boundingBox();
  await newButton.hover();
  await expect(newButton).toHaveCSS('cursor', 'pointer');
  await expect(newButton).toHaveCSS('transform', 'none');
  expect(await newButton.boundingBox()).toEqual(before);
  await expect(shell.getByTestId('toggle-theme')).toHaveCSS('cursor', 'pointer');
  await expect(shell.getByTestId('chat-search-toggle')).toHaveCSS('cursor', 'pointer');

  const chat = await activeChat(app);
  await expect(chat.locator('button:not(:disabled)').first()).toHaveCSS('cursor', 'pointer');

  await projectRow(shell, await projectKeyOf(app, path.basename(home.project))).click({ button: 'right' });
  const overlay = await readyOverlay(app);
  await expect(overlayMenu(overlay).getByRole('menuitem').first()).toHaveCSS('cursor', 'pointer');
  await overlay.keyboard.press('Escape');
  await expect(overlayMenu(overlay)).toHaveCount(0);
});

test("D42: main publishes each project's branch from git's HEAD, trusted or not; the chat header and the chat list's Project folder header show it, the project header never does, and both follow a checkout made outside the app", async ({ home, launch }) => {
  await git(home, home.project, 'init', '-q', '-b', 'main');
  await git(home, home.project, 'commit', '-q', '--allow-empty', '-m', 'init');
  // a stored chat, so the chat list has its Project folder group
  seedStoredChat(home, home.project, { title: 'stored chat', at: new Date() });
  // An untrusted project opened at a subfolder of its repository.
  const monorepo = path.join(home.root, 'p', 'mono');
  const subfolder = path.join(monorepo, 'packages', 'app');
  fs.mkdirSync(subfolder, { recursive: true });
  await git(home, monorepo, 'init', '-q', '-b', 'main');
  const plain = path.join(home.root, 'p', 'plain');
  fs.mkdirSync(plain, { recursive: true });

  const { app } = await launch();
  const shell = await openProject(app, home.project);
  // Each add waits for its project, so the next add's trust answer never reaches this one's prompt.
  for (const [dir, trust] of [[subfolder, false], [plain, true]] as const) {
    await addProject(app, dir, trust);
    await expect.poll(async () => (await shellState(app)).projects.some((p) => p.fsPath === dir)).toBe(true);
  }

  const project = async (dir: string) => (await shellState(app)).projects.find((p) => p.fsPath === dir);
  await expect.poll(async () => (await project(home.project))?.branch).toBe('main');
  await expect.poll(async () => (await project(subfolder))?.branch).toBe('main');
  expect((await project(subfolder))?.trusted).toBe(false);
  expect((await project(plain))?.branch).toBeUndefined();

  // The selected chat's header reads the same branch for its own folder.
  const homeKey = (await project(home.project))!.key;
  await projectRow(shell, homeKey).click();
  await expect.poll(async () => (await shellState(app)).selected.projectKey).toBe(homeKey);
  const headerBranch = (await activeChat(app)).getByTestId('chat-header-branch');
  await expect(headerBranch).toHaveText('main');
  await expect(headerBranch).toHaveAttribute('dir', 'ltr');
  const projectGroup = chatList(shell).getByRole('option', { name: /^Project folder\b/ });
  const groupNames = (branch: string): RegExp => new RegExp(`^Project folder · ${escapeRegExp(branch)}, `);
  await expect(projectGroup).toHaveAccessibleName(groupNames('main'));

  await git(home, home.project, 'checkout', '-q', '-b', 'feature/x');
  await expect.poll(async () => (await project(home.project))?.branch).toBe('feature/x');
  await expect(headerBranch).toHaveText('feature/x');
  await expect(projectGroup).toHaveAccessibleName(groupNames('feature/x'));
  // D19: the project header says where the project lives, never its branch
  await expect(shell.getByTestId('project-header')).not.toContainText('feature/x');

  await git(home, home.project, 'checkout', '-q', '--detach');
  const shortId = (await git(home, home.project, 'rev-parse', 'HEAD')).slice(0, 7);
  await expect.poll(async () => (await project(home.project))?.branch).toBe(shortId);
  await expect(headerBranch).toHaveText(shortId);
  await expect(projectGroup).toHaveAccessibleName(groupNames(shortId));
});

// An idle new chat parks instead of closing; it stays listed until Delete and comes back with its setup, mode and YOLO.
test('parked new chats: an idle new chat stays listed unloaded, comes back with its model, plan mode and YOLO, survives a relaunch, and Delete closes it', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(240_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    seedSidebarWithRoomForChats(home);
    let desktop = await launch({ env: OTHER_MODEL_ENV });
    let app = desktop.app;
    let shell = await openProject(app, home.project);
    const stored = await newStoredChat(app, shell, 'kept stored');

    // A new chat with a model, plan mode and YOLO of its own.
    const known = [await activeChat(app)];
    await clickSectionAction(shell, 'new-chat');
    const fresh = await nextChat(app, known);
    const freshId = (await selectedChatId(app))!;
    expect(freshId.startsWith('new:')).toBe(true);
    await expect(chatInput(fresh)).toBeVisible();
    const modelLabel = fresh.getByTestId('composer-model');
    const defaultModel = await modelLabel.textContent();
    await postFromWebview(fresh, { type: 'setActiveModel', model: OTHER_MODEL });
    await expect(modelLabel).not.toHaveText(defaultModel ?? '');
    const chosenModel = await modelLabel.textContent();
    await postFromWebview(fresh, { type: 'setPermissionMode', mode: 'plan' });
    await expect(fresh.getByTestId('composer-mode')).toHaveAccessibleName(/^Plan mode/);
    await fresh.getByTestId('composer-yolo').click();
    await expect(fresh.getByTestId('composer-yolo')).toHaveAttribute('aria-pressed', 'true');

    // Leaving it parks it: its page unloads and its row stays.
    await clickChat(shell, stored);
    await expect.poll(() => selectedChatId(app)).toBe(stored);
    await expect.poll(async () => (await chatEntry(app, freshId))?.loaded).toBe(false);
    await expect(chatRow(shell, freshId)).toBeVisible();

    // Selecting it re-creates it with its setup, mode and YOLO.
    const restoredChat = async (): Promise<Page> => {
      await clickChat(shell, freshId);
      await expect.poll(() => selectedChatId(app)).toBe(freshId);
      const page = await activeChat(app);
      await expect(chatInput(page)).toBeVisible();
      await expect(page.getByTestId('composer-mode')).toHaveAccessibleName(/^Plan mode/);
      await expect(page.getByTestId('composer-model')).toHaveText(chosenModel ?? '');
      await expect(page.getByTestId('composer-yolo')).toHaveAttribute('aria-pressed', 'true');
      return page;
    };
    await restoredChat();
    await expect.poll(async () => (await chatEntry(app, freshId))?.loaded).toBe(true);

    // Parked again, then a relaunch: the row is still there, and selecting it brings the setup back.
    await clickChat(shell, stored);
    await expect.poll(async () => (await chatEntry(app, freshId))?.loaded).toBe(false);
    await desktop.close();
    desktop = await launch({ env: OTHER_MODEL_ENV });
    app = desktop.app;
    shell = await readyShell(app);
    await expect(chatRow(shell, freshId)).toBeVisible();
    expect((await chatEntry(app, freshId))?.loaded).toBe(false);
    await restoredChat();

    // Delete closes it for good with no question: its setup is all it holds.
    await clickChat(shell, stored);
    await expect.poll(async () => (await chatEntry(app, freshId))?.loaded).toBe(false);
    await clickRowAction(shell, freshId, 'delete');
    await expect(chatRow(shell, freshId)).toHaveCount(0);
    expect((await overlayViewState(app)).visible).toBe(false);
    expect((await listChats(app)).chats.map((chat) => chat.id)).not.toContain(freshId);
    await desktop.close();
    desktop = await launch({ env: OTHER_MODEL_ENV });
    app = desktop.app;
    shell = await readyShell(app);
    await expect(chatRow(shell, stored)).toBeVisible();
    expect((await listChats(app)).chats.map((chat) => chat.id)).not.toContain(freshId);
  } finally {
    await stub.close();
  }
});

// New Chat reuses an idle empty new chat, parked or loaded, and gives it what a fresh chat would: the folder's mode and YOLO.
test('New Chat reusing an empty new chat, parked or loaded, starts it in the default mode with YOLO off, whatever it was given', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(180_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    seedSidebarWithRoomForChats(home);
    const { app } = await launch();
    const shell = await openProject(app, home.project);
    const stored = await newStoredChat(app, shell, 'kept stored');

    const known = [await activeChat(app)];
    await clickSectionAction(shell, 'new-chat');
    const draft = await nextChat(app, known);
    const draftId = (await selectedChatId(app))!;
    expect(draftId.startsWith('new:')).toBe(true);
    await expect(chatInput(draft)).toBeVisible();
    const giveModeAndYolo = async (page: Page): Promise<void> => {
      await postFromWebview(page, { type: 'setPermissionMode', mode: 'plan' });
      await expect(page.getByTestId('composer-mode')).toHaveAccessibleName(/^Plan mode/);
      await page.getByTestId('composer-yolo').click();
      await expect(page.getByTestId('composer-yolo')).toHaveAttribute('aria-pressed', 'true');
    };
    const startsFresh = async (): Promise<Page> => {
      await expect.poll(() => selectedChatId(app)).toBe(draftId);
      const page = await activeChat(app);
      await expect(chatInput(page)).toBeVisible();
      await expect(page.getByTestId('composer-mode')).toHaveAccessibleName(/^Ask before edits/);
      await expect(page.getByTestId('composer-yolo')).toHaveAttribute('aria-pressed', 'false');
      return page;
    };
    await giveModeAndYolo(draft);

    // Parked: New Chat unparks it with the folder's defaults, not the mode and YOLO its park kept.
    await clickChat(shell, stored);
    await expect.poll(async () => (await chatEntry(app, draftId))?.loaded).toBe(false);
    await clickSectionAction(shell, 'new-chat');
    const unparked = await startsFresh();

    // Loaded: New Chat renews it in place with the same defaults.
    await giveModeAndYolo(unparked);
    await clickSectionAction(shell, 'new-chat');
    await startsFresh();
  } finally {
    await stub.close();
  }
});
