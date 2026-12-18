import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { activeChat, expect, nextChat, panelIdOf, test } from './support/fixtures';
import { seedStubModel } from './support/hermetic';
import { startOpenAIStub } from './support/openai-stub';
import { killRenderer } from './support/renderer-kill';
import { openProjectChat, saveScreenshot } from './support/screenshots';
import { codeEditor, editorShows, openInEditor } from './support/editor';
import {
  countPopupFocus,
  onMainWindow,
  overlayPage,
  popupFocusRequests,
  popupPage,
  popupToasts,
  popupWindowState,
  pressKeys,
  PRIMARY,
  selectedProjectKey,
  setWindowFocused,
  SHELL_URL,
  shellState,
  viewFocused,
} from './support/shell';
import { addProject, answerDialogs, askedDialogs, chatInput, clickMenu, hostMessages, postFromWebview, recordHostMessages, sendAndAwaitEcho, settledBox, TRUST_PROMPT } from './support/ui';
import { chatList, chatRow, clickSectionAction, listChats, projectKeyOf, projectRow, projectsList, readyShell } from './support/shell-ui';
import { menuItem, overlayMenu, readyOverlay } from './support/overlay';
import { storedSidebar } from './support/projects';
import { toolPane, toolTab } from './support/dock';
import { outsideActivation, outsideRestore } from './support/window-activation';

const selectedChat = async (app: ElectronApplication): Promise<string | undefined> => (await shellState(app)).selected.chatId;
const urlOf = (page: Page): string => `/panel/${panelIdOf(page)}/`;

async function menuItemEnabled(app: ElectronApplication, id: string): Promise<boolean> {
  return app.evaluate(({ Menu }, itemId) => Menu.getApplicationMenu()?.getMenuItemById(itemId)?.enabled ?? false, id);
}

/** Whether the window's own page (the shell) holds keyboard focus rather than a chat view. */
async function shellFocused(app: ElectronApplication): Promise<boolean> {
  return onMainWindow(app, (win) => win.webContents.isFocused());
}

/** Waits for the selection to move to a chat other than `previous`, and returns its page once it is ready. */
async function nextSelected(app: ElectronApplication, previous: string | undefined): Promise<{ id: string; page: Page }> {
  await expect.poll(async () => {
    const id = await selectedChat(app);
    return id !== undefined && id !== previous;
  }).toBe(true);
  const page = await activeChat(app);
  await expect(chatInput(page)).toBeVisible();
  return { id: (await selectedChat(app))!, page };
}

const HOLD_CHAT_PAGES = path.join(import.meta.dirname, 'support', 'hold-chat-pages.cjs');

interface ChatPages {
  held(): number;
  release(): void;
  focusGains(id: number): number;
  domReady(id: number): boolean;
}

async function heldChatPages(app: ElectronApplication): Promise<number> {
  return app.evaluate(() => (globalThis as unknown as { __e2eChatPages: ChatPages }).__e2eChatPages.held());
}

async function releaseChatPages(app: ElectronApplication): Promise<void> {
  await app.evaluate(() => (globalThis as unknown as { __e2eChatPages: ChatPages }).__e2eChatPages.release());
}

/** How many times the page's view gained keyboard focus, and whether its document is ready, as main saw them. */
async function chatPageFocus(app: ElectronApplication, page: Page): Promise<{ gains: number; ready: boolean }> {
  return app.evaluate(({ webContents }, url) => {
    const pages = (globalThis as unknown as { __e2eChatPages: ChatPages }).__e2eChatPages;
    const id = webContents.getAllWebContents().find((contents) => contents.getURL() === url)!.id;
    return { gains: pages.focusGains(id), ready: pages.domReady(id) };
  }, page.url());
}

// The window's activation focuses the window's own page first; the chat's composer then takes focus once, from main.
test('a launch focuses the selected chat\'s composer once its page is ready, and New Chat focuses the chat it opens', async ({ foreground: _foreground, launch }) => {
  const { app } = await launch({ require: HOLD_CHAT_PAGES });
  await expect.poll(() => heldChatPages(app)).toBe(1);
  await expect.poll(() => shellFocused(app)).toBe(true);
  await releaseChatPages(app);
  const chat = await activeChat(app);
  await expect(chatInput(chat)).toBeFocused();
  await expect.poll(() => viewFocused(app, chat)).toBe(true);
  expect(await shellFocused(app)).toBe(false);
  expect(await chatPageFocus(app, chat)).toEqual({ gains: 1, ready: true });

  // a chat holding a draft is never reused for New Chat, so New Chat opens a fresh one
  await chatInput(chat).fill('A draft');
  const projectKey = (await shellState(app)).selected.projectKey!;
  await expect.poll(async () => (await listChats(app, projectKey)).chats.some((row) => row.draft === true)).toBe(true);
  await clickMenu(app, 'damocles.newChat');
  const opened = await nextChat(app, [chat]);
  await expect(chatInput(opened)).toBeVisible();
  await expect.poll(() => viewFocused(app, opened)).toBe(true);
  expect(await shellFocused(app)).toBe(false);
});

interface WindowSwitch {
  __e2eOther: Electron.BrowserWindow;
  __e2eMainEvent: 'focus' | 'blur' | undefined;
}

// On macOS isFocused() reads key status while 'focus' and 'blur' report main status, which AppKit can report later, and
// main's activation focus runs on the events; a switch is done once both agree.
const mainWindowSwitched = (app: ElectronApplication, event: 'focus' | 'blur'): Promise<boolean> =>
  app.evaluate(({ BrowserWindow }, [url, expected]) => {
    const main = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === url)!;
    return (globalThis as unknown as WindowSwitch).__e2eMainEvent === expected && main.isFocused() === (expected === 'focus');
  }, [SHELL_URL, event] as const);

/** Activates another window of the app, as Alt+Tab away does. */
async function switchAway(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow }, url) => {
    const g = globalThis as unknown as WindowSwitch;
    g.__e2eMainEvent = undefined;
    BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === url)!.once('blur', () => {
      g.__e2eMainEvent = 'blur';
    });
    const other = new BrowserWindow({ width: 320, height: 240, show: false });
    g.__e2eOther = other;
    other.show();
    other.focus();
  }, SHELL_URL);
  await expect.poll(() => mainWindowSwitched(app, 'blur')).toBe(true);
}

/** Activates the main window again after switchAway, as Alt+Tab back does. */
async function switchBack(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ BrowserWindow }, url) => {
    const g = globalThis as unknown as WindowSwitch;
    const main = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === url)!;
    g.__e2eMainEvent = undefined;
    main.once('focus', () => {
      g.__e2eMainEvent = 'focus';
    });
    main.focus();
  }, SHELL_URL);
  await expect.poll(() => mainWindowSwitched(app, 'focus')).toBe(true);
  // Never destroy(): the inspector can run an evaluate inside that window's compositor frame, and destroying it there fails
  // Chromium's CHECK(!inside_main_frame_) in ~LayerTreeHost (crbug.com/895883, Electron 44); close() destroys it in a later task.
  await app.evaluate(() => new Promise<void>((resolve) => {
    const other = (globalThis as unknown as WindowSwitch).__e2eOther;
    other.once('closed', () => resolve());
    other.close();
  }));
}

async function switchAwayAndBack(app: ElectronApplication): Promise<void> {
  await switchAway(app);
  await switchBack(app);
}

/** Waits for the sidebar to list the selected chat; until it does, F6 lands on the rail (Sidebar.vue focusCurrentRow). */
async function selectedChatListed(shell: Page): Promise<void> {
  await expect(chatList(shell).getByRole('option', { selected: true })).toBeVisible();
}

test('switching to another window and back returns keyboard focus to the part the user left', async ({ foreground: _foreground, launch }) => {
  const { app } = await launch();
  const shell = await readyShell(app);
  const chat = await activeChat(app);
  await expect(chatInput(chat)).toBeFocused();
  await expect.poll(() => viewFocused(app, chat)).toBe(true);

  await switchAwayAndBack(app);
  await expect.poll(() => viewFocused(app, chat)).toBe(true);
  expect(await shellFocused(app)).toBe(false);
  await expect(chatInput(chat)).toBeFocused();

  // A part of the window's own page keeps focus too.
  await selectedChatListed(shell);
  await pressKeys(app, urlOf(chat), 'F6');
  await expect(chatList(shell)).toBeFocused();
  await switchAwayAndBack(app);
  await expect.poll(() => shellFocused(app)).toBe(true);
  expect(await viewFocused(app, chat)).toBe(false);
  await expect(chatList(shell)).toBeFocused();
});

// A question asked while the window is inactive waits for it to activate to take focus and flashes the taskbar button; when
// it is answered first, as a test runner or another app holding the foreground makes happen, neither outlives it.
test('a question answered while the window is inactive leaves keyboard focus where the user left it, and its flash stops with it', async ({ foreground: _foreground, home, launch }) => {
  const { app } = await launch();
  await addProject(app, home.project, false);
  const shell = await readyShell(app);
  const chat = await activeChat(app);
  await expect.poll(() => viewFocused(app, chat)).toBe(true);
  await selectedChatListed(shell);
  await pressKeys(app, urlOf(chat), 'F6');
  await expect(chatList(shell)).toBeFocused();
  await app.evaluate(({ BrowserWindow }, url) => {
    const flashes: boolean[] = [];
    (globalThis as unknown as { __e2eFlashes: boolean[] }).__e2eFlashes = flashes;
    BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === url)!.flashFrame = (on) => {
      flashes.push(on);
    };
  }, SHELL_URL);

  await switchAway(app);
  await answerDialogs(app, { [TRUST_PROMPT]: "Don't Trust" });
  const key = await projectKeyOf(app, 'alpha');
  await shell.evaluate((projectKey) => window.damoclesShell!.grantTrust(projectKey), key);
  expect((await askedDialogs(app)).filter((dialog) => dialog.message.startsWith(TRUST_PROMPT)).map((dialog) => dialog.answered)).toEqual(["Don't Trust", "Don't Trust"]);
  expect(await app.evaluate(() => (globalThis as unknown as { __e2eFlashes: boolean[] }).__e2eFlashes)).toEqual([true, false]);

  await switchBack(app);
  await expect.poll(() => shellFocused(app)).toBe(true);
  expect(await viewFocused(app, chat)).toBe(false);
  await expect(chatList(shell)).toBeFocused();
});

async function mainWindowMinimized(app: ElectronApplication): Promise<boolean> {
  return app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === url)!.isMinimized(), SHELL_URL);
}

// Each restore starts as soon as the window reports itself minimized, which on macOS can be before AppKit reports its
// blur; X11 sends focus to a window it is minimizing.
test('restoring the minimized window returns keyboard focus to the chat composer', async ({ foreground: _foreground, launch, secondLaunch }) => {
  const { app } = await launch();
  const chat = await activeChat(app);
  await expect(chatInput(chat)).toBeFocused();
  await expect.poll(() => viewFocused(app, chat)).toBe(true);
  const activate = outsideActivation();
  const restoreFromOutside = outsideRestore();
  const restores: Array<[string, () => Promise<void>]> = [
    ['BrowserWindow.restore()', async () => {
      await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === url)!.restore(), SHELL_URL);
    }],
    // it hands its arguments to the running app, which shows its window, and exits
    ['a second launch', async () => expect(await secondLaunch()).toBe(0)],
    ...(activate ? [['an activation from outside the app', () => activate(app)] as [string, () => Promise<void>]] : []),
    // Windows reports 'focus' before 'restore' here while isFocused() is still false.
    ...(restoreFromOutside ? [['ShowWindow(SW_RESTORE) and SetForegroundWindow from outside the app', () => restoreFromOutside(app)] as [string, () => Promise<void>]] : []),
  ];

  for (const [how, restore] of restores) {
    await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL() === url)!.minimize(), SHELL_URL);
    await expect.poll(() => mainWindowMinimized(app), { message: how }).toBe(true);
    await restore();
    await expect.poll(() => viewFocused(app, chat), { message: how }).toBe(true);
    expect(await mainWindowMinimized(app), how).toBe(false);
    expect(await shellFocused(app), how).toBe(false);
    await expect(chatInput(chat), how).toBeFocused();
  }
});

// A CDP key press never reaches before-input-event, where main sees the user's keys, so the key goes through pressKeys.
for (const [action, act] of [
  ['a click', async (_app: ElectronApplication, shell: Page) => {
    await clickSectionAction(shell, 'chat-search-toggle');
    await expect(shell.getByTestId('chat-search')).toBeFocused();
  }],
  ['a key', async (app: ElectronApplication, shell: Page) => {
    await pressKeys(app, SHELL_URL, 'Tab');
    // On macOS the key reaches the page through the window server, after pressKeys returns.
    await expect(shell.getByTestId('app-menu')).toBeFocused();
  }],
] as const) {
  test(`${action} in the window before the chat's page is ready keeps keyboard focus where the user put it`, async ({ foreground: _foreground, launch }) => {
    const { app } = await launch({ require: HOLD_CHAT_PAGES });
    await expect.poll(() => heldChatPages(app)).toBe(1);
    const shell = await readyShell(app);
    // The shell renders once its first state arrives, after its preload is ready; a key sent before then focuses nothing.
    await expect(shell.getByTestId('app-menu')).toBeVisible();
    await expect.poll(() => shellFocused(app)).toBe(true);
    await act(app, shell);
    const userFocus = await shell.evaluate(() => document.activeElement?.outerHTML.slice(0, 200));

    await releaseChatPages(app);
    const chat = await activeChat(app);
    await expect.poll(async () => (await chatPageFocus(app, chat)).ready).toBe(true);
    await expect(chatInput(chat)).toBeVisible();
    expect(await chatPageFocus(app, chat)).toEqual({ gains: 0, ready: true });
    expect(await viewFocused(app, chat)).toBe(false);
    expect(await shellFocused(app)).toBe(true);
    expect(await shell.evaluate(() => document.activeElement?.outerHTML.slice(0, 200))).toBe(userFocus);
  });
}

test('menu accelerators work while focus is in the chat view: New Chat, Next and Previous Chat, Toggle Sidebar, F6 and the prompt navigator', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(180_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const { app } = await launch();
    const shell = await readyShell(app);
    // A test runner's window may never hold OS focus, and a turn settling in an unfocused window raises a done popup,
    // which would make the popups an F6 stop; the window reports itself focused instead.
    await setWindowFocused(app, true);
    const first = await activeChat(app);
    await expect(chatInput(first)).toBeVisible();
    await sendAndAwaitEcho(first, 'first chat');
    await expect.poll(async () => (await selectedChat(app))?.startsWith('new:')).toBe(false);
    const firstId = (await selectedChat(app))!;

    // New Chat: Ctrl+N (Cmd+N on macOS) from the chat view starts a chat in the selected project.
    await pressKeys(app, urlOf(first), 'N', [PRIMARY]);
    const second = await nextSelected(app, firstId);
    expect(second.id.startsWith('new:')).toBe(true);
    await sendAndAwaitEcho(second.page, 'second chat');
    await expect.poll(async () => (await selectedChat(app))?.startsWith('new:')).toBe(false);
    const secondId = (await selectedChat(app))!;
    // Next and Previous Chat walk the sidebar's list, which lists the second chat once its first prompt is stored.
    await expect.poll(async () => (await listChats(app)).chats.map((chat) => chat.id).sort()).toEqual([firstId, secondId].sort());

    // Next and Previous Chat, with both key pairs.
    await pressKeys(app, urlOf(second.page), 'Tab', ['control']);
    await expect.poll(() => selectedChat(app)).toBe(firstId);
    await pressKeys(app, urlOf(first), 'Tab', ['control', 'shift']);
    await expect.poll(() => selectedChat(app)).toBe(secondId);
    await pressKeys(app, urlOf(second.page), 'PageDown', [PRIMARY]);
    await expect.poll(() => selectedChat(app)).toBe(firstId);
    await pressKeys(app, urlOf(first), 'PageUp', [PRIMARY]);
    await expect.poll(() => selectedChat(app)).toBe(secondId);

    // Toggle Sidebar: Ctrl+B (Cmd+B) from the chat view hides and shows the sidebar.
    await pressKeys(app, urlOf(second.page), 'B', [PRIMARY]);
    await expect.poll(async () => (await shellState(app)).layout.sidebarVisible).toBe(false);
    // The sidebar slides out of view and leaves the focus order.
    await expect(shell.getByTestId('sidebar')).toHaveAttribute('inert', '');
    await expect(shell.getByTestId('toggle-sidebar')).toHaveAttribute('aria-pressed', 'false');
    await pressKeys(app, urlOf(second.page), 'B', [PRIMARY]);
    await expect.poll(async () => (await shellState(app)).layout.sidebarVisible).toBe(true);
    await expect(shell.getByTestId('sidebar')).not.toHaveAttribute('inert');

    // F6 from the chat view lands on the sidebar's current row; the next F6 goes back to the chat.
    await pressKeys(app, urlOf(second.page), 'F6');
    await expect.poll(() => shellFocused(app)).toBe(true);
    await expect(chatList(shell)).toBeFocused();
    const activeRowId = await chatList(shell).getAttribute('aria-activedescendant');
    expect(activeRowId).toBe(await chatRow(shell, secondId).getAttribute('id'));
    // The listbox works by keyboard alone: Down moves the active row, Enter selects it.
    await shell.keyboard.press('ArrowDown');
    await expect(chatList(shell)).toHaveAttribute('aria-activedescendant', (await chatRow(shell, firstId).getAttribute('id'))!);
    await shell.keyboard.press('Enter');
    await expect.poll(() => selectedChat(app)).toBe(firstId);
    await pressKeys(app, '/shell/', 'F6');
    await expect.poll(() => shellFocused(app)).toBe(false);

    // Open Chat: Ctrl+Shift+U (Cmd+Shift+U) opens a chat as well.
    await pressKeys(app, urlOf(first), 'U', [PRIMARY, 'shift']);
    const third = await nextSelected(app, firstId);

    // Prompt navigator: Ctrl+K (Cmd+K) reaches the selected chat through the same message VS Code's command posts.
    await recordHostMessages(third.page);
    await pressKeys(app, urlOf(third.page), 'K', [PRIMARY]);
    await expect.poll(async () => (await hostMessages(third.page, 'togglePromptNavigator')).length).toBe(1);

    // Browser DevTools (F12) is bound only while a page tab is the active editor tab, and New Browser Page only with the browser
    // feature on, as it is by default.
    expect(await menuItemEnabled(app, 'damocles.togglePromptNavigator')).toBe(true);
    expect(await menuItemEnabled(app, 'damocles.browser.toggleDevTools')).toBe(false);
    expect(await menuItemEnabled(app, 'damocles.browser.newPage')).toBe(true);
  } finally {
    await stub.close();
  }
});

// Text of the crash notice in src/desktop/main/index.ts and of the notice src/core/chat-panel/message-router/handlers/workspace-handlers.ts shows.
const GAVE_UP = 'A chat stopped working because its page kept crashing.';
const NO_SESSION = 'No active chat to view';

/** Whether the popup window is the active window and its page holds keyboard focus. */
async function popupFocused(app: ElectronApplication): Promise<boolean> {
  const popup = await popupWindowState(app);
  return popup !== undefined && popup.focused && popup.pageFocused;
}

async function popupVisible(app: ElectronApplication): Promise<boolean> {
  return (await popupWindowState(app))?.visible ?? false;
}

/** The accessible name of the popup page's focused control in the toast stack, with its focus ring showing. */
async function focusedToastControl(popup: Page): Promise<string | null> {
  return popup.evaluate(() => {
    const active = document.activeElement;
    if (!active?.matches(':focus-visible') || !active.closest('[data-testid="overlay-toasts"]')) return null;
    return active.getAttribute('aria-label') ?? active.textContent?.trim() ?? null;
  });
}

test('F6 reaches the desktop popups only while one shows, Tab stays in them, Enter runs an action and Escape leaves, and focus returns to the part it came from', async ({ foreground: _foreground, launch }, testInfo) => {
  test.setTimeout(180_000);
  const desktop = await launch();
  const { app } = desktop;
  const shell = await readyShell(app);
  const chat = await activeChat(app);
  await expect(chatInput(chat)).toBeVisible();

  // F6 from the chat focuses the popup window and lands on a notice's Dismiss button with its ring showing; Tab stays in
  // the stack, and Escape leaves the popup showing and gives focus back to the chat in the main window.
  await postFromWebview(chat, { type: 'openSessionLog' });
  const popup = await popupPage(app);
  const notice = popupToasts(popup).filter({ hasText: NO_SESSION });
  await expect(notice).toBeVisible();
  expect(await popupFocused(app)).toBe(false);
  await countPopupFocus(app);
  await pressKeys(app, urlOf(chat), 'F6');
  await expect.poll(() => popupFocusRequests(app)).toBe(1);
  await expect.poll(() => focusedToastControl(popup)).toBe('Dismiss notification');
  await popup.keyboard.press('Tab');
  expect(await focusedToastControl(popup)).toBe('Dismiss notification');
  await popup.keyboard.press('Escape');
  await expect.poll(() => viewFocused(app, chat)).toBe(true);
  expect(await popupFocused(app)).toBe(false);
  await expect(notice).toBeVisible();

  // Shift+F6 from the sidebar wraps to it too; dismissing it there hides the window and gives focus back to the sidebar.
  await pressKeys(app, urlOf(chat), 'F6', ['shift']);
  await expect(chatList(shell)).toBeFocused();
  await pressKeys(app, '/shell/', 'F6', ['shift']);
  await expect.poll(() => popupFocusRequests(app)).toBe(2);
  await expect.poll(() => focusedToastControl(popup)).toBe('Dismiss notification');
  await popup.keyboard.press('Enter');
  await expect.poll(() => popupVisible(app)).toBe(false);
  await expect.poll(() => shellFocused(app)).toBe(true);
  await expect(chatList(shell)).toBeFocused();

  // With no popup showing, F6 skips it: Shift+F6 from the sidebar wraps to the chat.
  await pressKeys(app, '/shell/', 'F6', ['shift']);
  await expect.poll(() => viewFocused(app, chat)).toBe(true);
  expect(await popupFocusRequests(app)).toBe(2);

  // A chat whose page keeps crashing leaves a Reload Chat toast: the fourth crash within a minute is not reloaded.
  const panelId = panelIdOf(chat);
  const loadedRenderer = (): Promise<number> => app.evaluate(({ webContents }, id) => {
    const w = webContents.getAllWebContents().find((c) => c.getURL().includes(`/panel/${id}/`));
    return w && !w.isCrashed() && !w.isLoading() ? w.getOSProcessId() : 0;
  }, panelId);
  for (let i = 0; i < 4; i++) {
    await expect.poll(loadedRenderer).not.toBe(0);
    await killRenderer(app, `/panel/${panelId}/`);
    await expect.poll(() => desktop.output().split(`[views] panel ${panelId} renderer gone`).length - 1).toBe(i + 1);
  }
  await expect(popupToasts(popup).filter({ hasText: GAVE_UP })).toBeVisible();

  // F6 reaches the toast's action; Enter runs it: the chat loads again, which focuses it, and the emptied popup window hides without keeping focus.
  await pressKeys(app, '/shell/', 'F6', ['shift']);
  await expect.poll(() => popupFocusRequests(app)).toBe(3);
  await expect.poll(() => focusedToastControl(popup)).toBe('Reload Chat');
  await saveScreenshot(popup, testInfo, 'toast-keyboard-focus');
  await popup.keyboard.press('Enter');
  await expect.poll(loadedRenderer).not.toBe(0);
  await expect.poll(() => popupVisible(app)).toBe(false);
  await expect.poll(() => viewFocused(app, chat)).toBe(true);
  expect(await popupFocused(app)).toBe(false);
});

test('copy, paste and select all work in the chat input through the platform shortcuts', async ({ clipboard, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const { app } = await launch();
    const tab = await activeChat(app);
    const input = chatInput(tab);
    await expect(input).toBeVisible();
    const page = urlOf(tab);
    await clipboard.writeText(app, '');

    await input.fill('copy me across');
    await input.focus();
    await pressKeys(app, page, 'A', [PRIMARY]);
    await expect.poll(() => tab.evaluate(() => {
      const el = document.activeElement as HTMLTextAreaElement | null;
      return el ? el.value.slice(el.selectionStart, el.selectionEnd) : '';
    })).toBe('copy me across');
    await pressKeys(app, page, 'C', [PRIMARY]);
    await expect.poll(() => clipboard.readText(app)).toBe('copy me across');

    await input.fill('');
    await input.focus();
    await pressKeys(app, page, 'V', [PRIMARY]);
    await expect(input).toHaveValue('copy me across');
  } finally {
    await stub.close();
  }
});

test('Find in Files, Replace in Files and Show All Commands work from the chat view and the editor; Find in Files seeds the editor\'s selection', async ({ foreground: _foreground, home, launch }) => {
  fs.mkdirSync(path.join(home.project, 'src'), { recursive: true });
  fs.writeFileSync(path.join(home.project, 'src', 'a.ts'), 'const seededWord = 1;\n');
  const { app } = await launch();
  const chat = await openProjectChat(app, home.project);
  const shell = await readyShell(app);
  const query = shell.getByTestId('search-query');

  // From the chat view: the dock's Search tab opens with its query focused.
  await pressKeys(app, urlOf(chat), 'F', [PRIMARY, 'shift']);
  await expect(query).toBeFocused();
  await expect(toolTab(shell, 'search')).toHaveAttribute('aria-selected', 'true');
  await expect(toolPane(shell, 'search')).toBeVisible();
  await expect(shell.getByTestId('search-replace')).toHaveCount(0);
  await pressKeys(app, urlOf(chat), 'H', [PRIMARY, 'shift']);
  await expect(shell.getByTestId('search-replace')).toBeVisible();
  await expect(query).toBeFocused();

  // From the editor: a single-line selection becomes the query, selected so typing replaces it.
  await openInEditor(app, { projectKey: await selectedProjectKey(app), relativePath: 'src/a.ts' });
  await editorShows(shell, 'seededWord');
  await codeEditor(shell).locator('.view-line', { hasText: 'seededWord' }).getByText('seededWord').dblclick();
  await pressKeys(app, '/shell/', 'F', [PRIMARY, 'shift']);
  await expect(query).toHaveValue('seededWord');
  await expect(query).toBeFocused();
  expect(await query.evaluate((input) => [(input as HTMLInputElement).selectionStart, (input as HTMLInputElement).selectionEnd])).toEqual([0, 'seededWord'.length]);

  const overlay = await overlayPage(app);
  await pressKeys(app, urlOf(chat), 'P', [PRIMARY, 'shift']);
  await expect(overlay.getByTestId('quick-pick')).toBeVisible();
  await expect(overlay.getByTestId('quick-pick-input')).toHaveValue('>');
  await overlay.getByTestId('quick-pick-input').press('Escape');
  await expect(overlay.getByTestId('quick-pick')).toHaveCount(0);
});

test('the project rail works by keyboard alone: arrows, Home and End move, Enter selects, Alt+Up and Alt+Down move the project, Shift+F10 opens its menu', async ({ foreground: _foreground, home, launch }) => {
  const parent = path.dirname(home.project);
  const folders = ['alpha', 'beta'].map((name) => path.join(parent, name));
  for (const folder of folders) fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(home.userData, 'projects.json'), JSON.stringify({ version: 1, projects: folders }));
  const { app } = await launch();
  const shell = await readyShell(app);
  const overlay = await readyOverlay(app);
  const list = projectsList(shell);
  await expect(list.locator('[role="option"][data-project-key]')).toHaveCount(2);
  const alpha = await projectKeyOf(app, 'alpha');
  const beta = await projectKeyOf(app, 'beta');
  const activeIs = async (row: ReturnType<typeof projectRow>): Promise<void> => expect(list).toHaveAttribute('aria-activedescendant', (await row.getAttribute('id'))!);

  await list.focus();
  // by host by default: the cap of This computer, then its projects
  await shell.keyboard.press('Home');
  await activeIs(shell.locator('[data-testid="project-group-header"][data-group="local"]'));
  await shell.keyboard.press('ArrowDown');
  await activeIs(projectRow(shell, alpha));
  // the tooltip follows the keyboard; the cap's may still be playing its exit
  await expect(shell.getByTestId('rail-tooltip').filter({ hasText: 'alpha' }).filter({ visible: true })).toBeVisible();
  await shell.keyboard.press('End');
  await activeIs(projectRow(shell, beta));
  await shell.keyboard.press('Enter');
  await expect.poll(() => selectedProjectKey(app)).toBe(beta);
  await expect(shell.getByTestId('project-header-name')).toHaveText('beta');
  await shell.keyboard.press('Alt+ArrowUp');
  await expect.poll(() => storedSidebar(home.userData).order).toEqual([beta, alpha]);
  await expect(shell.getByTestId('projects-announcement')).toHaveText('Moved beta up');
  await shell.keyboard.press('Alt+ArrowDown');
  await expect.poll(() => storedSidebar(home.userData).order).toEqual([alpha, beta]);
  await expect(shell.getByTestId('projects-announcement')).toHaveText('Moved beta down');
  await shell.keyboard.press('Alt+ArrowUp');
  await expect.poll(() => storedSidebar(home.userData).order).toEqual([beta, alpha]);
  await shell.keyboard.press('Shift+F10');
  await expect(overlayMenu(overlay)).toBeVisible();
  await expect(menuItem(overlay, 'moveUp')).toHaveAttribute('aria-disabled', 'true');
  await overlay.keyboard.press('Escape');
  await expect(overlayMenu(overlay)).toHaveCount(0);

  // The pointer moves it too: beta slides down to open the gap above it that alpha drops into, with no line drawn.
  const betaBox = await settledBox(projectRow(shell, beta));
  const alphaBox = await settledBox(projectRow(shell, alpha));
  const x = alphaBox.x + alphaBox.width / 2;
  const from = alphaBox.y + alphaBox.height / 2;
  await shell.mouse.move(x, from);
  await shell.mouse.down();
  await shell.mouse.move(x, from - 8, { steps: 4 });
  await expect(projectRow(shell, alpha)).toHaveAttribute('data-dragging', 'true');
  await shell.mouse.move(x, betaBox.y + betaBox.height * 0.25, { steps: 10 });
  await expect.poll(async () => Math.round((await settledBox(projectRow(shell, beta))).y - betaBox.y)).toBe(Math.round(alphaBox.y - betaBox.y));
  await shell.mouse.up();
  await expect.poll(() => storedSidebar(home.userData).order).toEqual([alpha, beta]);
  await expect(shell.getByTestId('projects-announcement')).toHaveText('Moved alpha up');
  expect(Math.round((await settledBox(projectRow(shell, alpha))).y)).toBe(Math.round(betaBox.y));
});

test('the Starred tabs work by keyboard alone: Left, Right, Home and End move, Ctrl+Shift+PageUp moves the tab and never an editor tab, Shift+F10 opens its menu, Enter opens and Delete unstars', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(240_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    for (const name of ['one.ts', 'two.ts']) fs.writeFileSync(path.join(home.project, name), `export const n = '${name}';\n`);
    const { app } = await launch();
    const first = await openProjectChat(app, home.project);
    await sendAndAwaitEcho(first, 'first chat');
    await expect.poll(async () => (await selectedChat(app))?.startsWith('new:')).toBe(false);
    const firstId = (await selectedChat(app))!;
    await pressKeys(app, urlOf(first), 'N', [PRIMARY]);
    const second = await nextSelected(app, firstId);
    await sendAndAwaitEcho(second.page, 'second chat');
    await expect.poll(async () => (await selectedChat(app))?.startsWith('new:')).toBe(false);
    const secondId = (await selectedChat(app))!;
    const shell = await readyShell(app);
    const projectKey = await selectedProjectKey(app);
    for (const name of ['one.ts', 'two.ts']) expect(await openInEditor(app, { projectKey, relativePath: name })).toMatchObject({ ok: true });
    const editorTitles = async (): Promise<string[]> => shell.getByTestId('editor-tab-title').allTextContents();
    await expect.poll(editorTitles).toEqual(['one.ts', 'two.ts']);
    for (const id of [firstId, secondId]) await shell.evaluate((chatId) => window.damoclesShell!.setStarred(chatId, true), id);
    const starred = async (): Promise<string[]> => (await shellState(app)).starred.map((star) => star.id);
    await expect.poll(starred).toEqual([firstId, secondId]);

    const tab = (id: string) => shell.locator(`[data-testid="starred-tab"][data-chat-id="${id}"]`);
    // the open chat's tab is the strip's tab stop
    await expect(tab(secondId)).toHaveAttribute('tabindex', '0');
    await tab(secondId).focus();
    await shell.keyboard.press('ArrowLeft');
    await expect(tab(firstId)).toBeFocused();
    await shell.keyboard.press('ArrowRight');
    await expect(tab(secondId)).toBeFocused();
    await shell.keyboard.press('Control+Shift+PageUp');
    await expect.poll(starred).toEqual([secondId, firstId]);
    await expect(shell.getByTestId('starred-tab-announcement')).toContainText('moved to position 1 of 2');
    expect(await editorTitles()).toEqual(['one.ts', 'two.ts']);
    // the first tab takes the key at the strip's end too, so the menu's Move Tab Left never runs; Right's focus move shows
    // the key was handled
    await shell.keyboard.press('Control+Shift+PageUp');
    await shell.keyboard.press('ArrowRight');
    await expect(tab(firstId)).toBeFocused();
    expect(await starred()).toEqual([secondId, firstId]);
    expect(await editorTitles()).toEqual(['one.ts', 'two.ts']);
    // Home and End reach the strip's ends
    await shell.keyboard.press('Home');
    await expect(tab(secondId)).toBeFocused();
    await shell.keyboard.press('End');
    await expect(tab(firstId)).toBeFocused();
    await shell.keyboard.press('Home');
    await expect(tab(secondId)).toBeFocused();

    const overlay = await readyOverlay(app);
    await shell.keyboard.press('Shift+F10');
    await expect(overlayMenu(overlay)).toBeVisible();
    await expect(menuItem(overlay, 'moveLeft')).toHaveAttribute('aria-disabled', 'true');
    await overlay.keyboard.press('Escape');
    await expect(overlayMenu(overlay)).toHaveCount(0);

    await tab(firstId).focus();
    await shell.keyboard.press('Enter');
    await expect.poll(() => selectedChat(app)).toBe(firstId);
    // main has answered since the keys, so a Move Tab it ran would show by now
    expect(await editorTitles()).toEqual(['one.ts', 'two.ts']);
    await tab(firstId).focus();
    await shell.keyboard.press('Delete');
    await expect.poll(starred).toEqual([secondId]);
    await expect(tab(secondId)).toBeFocused();
  } finally {
    await stub.close();
  }
});
