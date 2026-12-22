import { expect, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import type { ShellChat, ShellChatList } from '../../../src/desktop/preload/shell-channels';
import { menuItem, overlayMenu } from './overlay';
import { OVERLAY_URL, selectedProjectKey, shellPage, shellState } from './shell';
import { chatInput } from './ui';

/** Labels of every application menu item, depth first, with the item's id where it has one. */
export async function menuLabels(app: ElectronApplication): Promise<{ id: string; label: string }[]> {
  return app.evaluate(({ Menu }) => {
    const out: { id: string; label: string }[] = [];
    const walk = (items: Electron.MenuItem[]): void => {
      for (const item of items) {
        out.push({ id: item.id ?? '', label: item.label });
        if (item.submenu) walk(item.submenu.items);
      }
    };
    walk(Menu.getApplicationMenu()?.items ?? []);
    return out;
  });
}

/** The shell page with its preload ready. */
export async function readyShell(app: ElectronApplication): Promise<Page> {
  const shell = await shellPage(app);
  await shell.waitForFunction(() => window.damoclesShell !== undefined);
  return shell;
}

/** The selected project's chats as main lists them (newest first), with each chat's status and loaded flag. */
export async function listChats(app: ElectronApplication, projectKey?: string): Promise<ShellChatList> {
  const key = projectKey ?? (await selectedProjectKey(app));
  const shell = await readyShell(app);
  const list = await shell.evaluate(async (k) => window.damoclesShell!.listChats(k, (await window.damoclesShell!.getState()).revision), key);
  if (!list) throw new Error(`the project ${key} left the project list`);
  return list;
}

export async function chatEntry(app: ElectronApplication, chatId: string): Promise<ShellChat | undefined> {
  return (await listChats(app)).chats.find((chat) => chat.id === chatId);
}

export async function projectKeyOf(app: ElectronApplication, name: string): Promise<string> {
  const project = (await shellState(app)).projects.find((p) => p.name === name);
  if (!project) throw new Error(`no project ${name}`);
  return project.key;
}

/** A CSS attribute-selector string; project keys are paths, whose backslashes would otherwise read as escapes. */
export const cssString = (value: string): string => `"${value.replace(/[\\"]/g, (c) => `\\${c}`)}"`;

export const titleBar = (shell: Page): Locator => shell.getByTestId('title-bar');
export const sidebar = (shell: Page): Locator => shell.getByTestId('sidebar');
export const projectsList = (shell: Page): Locator => shell.getByTestId('sidebar-projects').getByRole('listbox');
export const projectRow = (shell: Page, key: string): Locator => shell.locator(`[role="option"][data-project-key=${cssString(key)}]`);
/** The project header, which shows while `key` is the selected project. */
export const projectHeader = (shell: Page, key: string): Locator => shell.locator(`[data-testid="project-header"][data-project-key=${cssString(key)}]`);
export const chatList = (shell: Page): Locator => shell.getByTestId('chat-list');
export const chatRow = (shell: Page, chatId: string): Locator => shell.locator(`[role="option"][data-chat-id=${cssString(chatId)}]`);

/** The tool pane that holds `inner`. */
export const sidebarSectionOf = (shell: Page, inner: Locator): Locator => shell.locator('section[data-dock-tool]').filter({ has: inner });

/**
 * Waits for the hover reveal's entering transform (d-actions-in) under `container`. A click on a still-moving action retries
 * with forced scrollIntoView alignments, which can scroll the row out from under the pointer and hide the action again.
 */
async function settleReveal(container: Locator): Promise<void> {
  await container.evaluate((element) => Promise.all(element.getAnimations({ subtree: true })
    .filter((animation) => animation instanceof CSSAnimation && animation.animationName === 'd-actions-in')
    .map((animation) => animation.finished.catch(() => undefined))));
}

/** Hovers `row` and clicks its `button` once the reveal the hover starts has ended. The caller takes the `foreground` fixture. */
export async function clickRevealed(row: Locator, button: Locator): Promise<void> {
  await row.hover();
  await expect(button).toBeVisible();
  await settleReveal(row);
  await button.click();
}

/**
 * A sidebar action, shown as a user shows it: VS Code's rule hides a tool pane's title actions until the pane is hovered or
 * holds focus, so this hovers the pane's header first; the rail foot, the project header and the chat list bar always show
 * theirs. The pointer stays there only while this worker holds the OS foreground, so a test calling this takes the
 * `foreground` fixture.
 */
export async function sectionAction(shell: Page, testId: string): Promise<Locator> {
  const action = shell.getByTestId(testId);
  const section = sidebarSectionOf(shell, action);
  if (await section.count() === 0) {
    await expect(action).toBeVisible();
    return action;
  }
  await section.getByTestId('sidebar-section-header').hover();
  await expect(action).toBeVisible();
  await settleReveal(section.getByTestId('sidebar-section-actions'));
  return action;
}

/** Clicks a sidebar action once shown as sectionAction shows it. */
export async function clickSectionAction(shell: Page, testId: string): Promise<void> {
  await (await sectionAction(shell, testId)).click();
}

/** Clicks a chat's row as a user does; main may refuse, so callers read the selection afterwards. */
export async function clickChat(shell: Page, chatId: string): Promise<void> {
  await chatRow(shell, chatId).click();
}

/**
 * Hovers a chat row and clicks one of its row actions (star, rename, tag, delete or the Actions menu); an action a narrow row
 * folds for want of room (ChatRow.vue fitActions) is chosen from the row's … menu instead, and from its context menu where the
 * row has room for neither (a nested row at the largest text). The caller takes the `foreground` fixture.
 */
export async function clickRowAction(shell: Page, chatId: string, action: 'star' | 'rename' | 'tag' | 'delete' | 'menu'): Promise<void> {
  const row = chatRow(shell, chatId);
  const button = row.getByTestId(`chat-action-${action}`);
  const more = row.getByTestId('chat-action-menu');
  // v-show folds an action whatever the hover, which only reveals the ones that fit
  const fits = (locator: Locator): Promise<boolean> => locator.evaluateAll((elements) => elements.some((element) => (element as HTMLElement).style.display !== 'none'));
  if (action !== 'menu' && !await fits(button) && !await fits(more)) {
    await row.click({ button: 'right' });
  } else {
    await row.hover();
    await expect(button.or(more).filter({ visible: true }).first()).toBeVisible();
    await settleReveal(row);
    if (action === 'menu' || await button.isVisible()) {
      await button.click();
      return;
    }
    await more.click();
  }
  const isOverlay = (page: Page): boolean => page.url() === OVERLAY_URL;
  const overlay = shell.context().pages().find(isOverlay) ?? await shell.context().waitForEvent('page', { predicate: isOverlay });
  await expect(overlayMenu(overlay)).toBeVisible();
  await menuItem(overlay, action).click();
  // a menu still leaving would be a second overlay menu beside the next one opened
  await expect(overlayMenu(overlay)).toHaveCount(0);
}

/** Renames a chat through the row's inline editor. */
export async function renameInline(shell: Page, chatId: string, name: string): Promise<void> {
  await clickRowAction(shell, chatId, 'rename');
  const input = shell.getByTestId('chat-rename').getByRole('textbox');
  await input.fill(name);
  await input.press('Enter');
}

/** Types into the selected chat's composer until main keeps the text as its draft, so New Chat opens a fresh chat beside it. */
export async function holdDraft(app: ElectronApplication, page: Page): Promise<void> {
  const chatId = (await shellState(app)).selected.chatId;
  await chatInput(page).fill('A draft New Chat leaves in place');
  await expect.poll(async () => (await listChats(app)).chats.find((chat) => chat.id === chatId)?.draft).toBe(true);
}
