import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from './support/fixtures';
import { overlayPage, selectedProjectKey, shellPage, shellState, viewBounds } from './support/shell';
import { chooseMenuItem, menuItem, overlayMenu, readyOverlay } from './support/overlay';
import { closeSettingsModal, openSettingsModal, setContentSize, settingsRow } from './support/settings';
import { hostMessage, openProjectChat, settled } from './support/screenshots';
import { activeTabTopRow, openInEditor, toggleTerminal } from './support/editor';
import { initRepo } from './support/git';
import { openScmProject, scmSection } from './support/scm';
import { sectionAction } from './support/shell-ui';
import { dockLayout, dockSash, foldTools, moreTools, openTool, paneHeading, paneSash, shownTabs, splitBelowButton, splitTool, tabMenu, toolPane, toolTab, toolTabs, unfoldTools, unsplitButton } from './support/dock';
import { DEFAULT_DOCK_LAYOUT, DEFAULT_GRID_LAYOUT, MAX_PANE_SIZE, MIN_PANE_SIZE, TOOL_IDS, type GridPane, type GridSlot, type ToolId } from '../../src/desktop/preload/shell-channels';

async function slots(app: ElectronApplication): Promise<Record<GridSlot, GridPane>> {
  return { ...(await shellState(app)).layout.grid.slots };
}

/**
 * Drags `pane` by its grip onto the point `at` (fractions of the layout grid), with the shell's own pointer, and returns the
 * zone the overlay highlighted just before the release. The shell keeps the pressed pointer and forwards it through main to the
 * overlay, which draws and hit-tests the zones.
 */
async function dragPane(app: ElectronApplication, shell: Page, pane: GridPane, at: { x: number; y: number }): Promise<string | null> {
  const overlay = await overlayPage(app);
  const grip = await shell.getByTestId(`pane-grip-${pane}`).boundingBox();
  const grid = await shell.getByTestId('layout-grid').boundingBox();
  if (!grip || !grid) throw new Error('grip or grid not laid out');
  await shell.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
  await shell.mouse.down();
  await shell.mouse.move(grip.x + grip.width / 2 + 12, grip.y + grip.height / 2 + 12, { steps: 3 });
  await expect(overlay.getByTestId('drop-zones')).toBeVisible();
  const target = { x: grid.x + grid.width * at.x, y: grid.y + grid.height * at.y };
  await shell.mouse.move(target.x, target.y, { steps: 8 });
  await expect(overlay.getByTestId('drop-zones-ghost')).toBeVisible();
  const hot = await overlay.getByTestId('drop-zones').getAttribute('data-hot');
  await shell.mouse.up();
  await expect(overlay.getByTestId('drop-zones')).toBeHidden();
  return hot;
}

test('the default grid is chat in main, editor in side, terminal hidden in bottom, and the chat view sits on the chat slot', async ({ home, launch }) => {
  const { app } = await launch();
  const chat = await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  expect((await shellState(app)).layout.grid).toEqual(DEFAULT_GRID_LAYOUT);
  await expect(shell.getByTestId('grid-pane-chat')).toHaveAttribute('data-slot', 'main');
  await expect(shell.getByTestId('grid-pane-editor')).toHaveAttribute('data-slot', 'side');
  await expect(shell.getByTestId('grid-pane-terminal')).toBeHidden();
  await expect(shell.getByTestId('editor-empty')).toContainText('Click a file in the sidebar to open it here.');
  const slot = await shell.getByTestId('chat-slot').boundingBox();
  await expect.poll(async () => {
    const bounds = await viewBounds(app, chat);
    return Math.abs(bounds.x - slot!.x) <= 2 && Math.abs(bounds.width - slot!.width) <= 2;
  }).toBe(true);
});

test("a chat page's modal layer scrims the grip gutter beside it, which takes no input until the layer closes", async ({ home, launch }) => {
  const { app } = await launch();
  const chat = await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  const gutter = shell.getByTestId('chat-gutter');
  const scrim = shell.getByTestId('chat-gutter-scrim');
  await expect(scrim).toHaveCount(0);

  await hostMessage(app, chat, { type: 'extensionUiRequest', requestId: 'e2e-modal', kind: 'confirm', title: 'Proceed?' });
  await expect(chat.getByTestId('extension-ui-dialog')).toBeVisible();
  await expect(scrim).toBeVisible();
  await expect(gutter).toHaveAttribute('inert', '');
  // the whole gutter, the grip's header cell included, in the page scrim's own color
  expect(await scrim.boundingBox()).toEqual(await gutter.boundingBox());
  const pageScrim = await chat.locator('.d-scrim').first().evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(await scrim.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(pageScrim);

  await hostMessage(app, chat, { type: 'extensionUiCancel', requestId: 'e2e-modal' });
  await expect(chat.getByTestId('extension-ui-dialog')).toBeHidden();
  await expect(scrim).toHaveCount(0);
  await expect(gutter).not.toHaveAttribute('inert');
});

test('at a larger font the grid never reaches past a window narrower than every minimum; its two columns share the room', async ({ home, launch }) => {
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await setContentSize(app, 1000, 660);
  // 16px host font: the sidebar's minimum and both columns' minimums together are wider than the window
  await shell.evaluate(() => document.documentElement.style.setProperty('--d-font-size', '16px'));
  await settled(shell);
  await expect.poll(() => shell.evaluate(() => {
    const right = (testId: string): number => document.querySelector(`[data-testid="${testId}"]`)!.getBoundingClientRect().right;
    return { grid: Math.round(right('layout-grid')), editor: Math.round(right('grid-pane-editor')), window: window.innerWidth };
  })).toEqual({ grid: 1000, editor: 1000, window: 1000 });
  const chat = await shell.getByTestId('grid-pane-chat').boundingBox();
  const editor = await shell.getByTestId('grid-pane-editor').boundingBox();
  expect(Math.abs(chat!.width - editor!.width)).toBeLessThanOrEqual(2);
});

test('the terminal dragged onto the side slot swaps with the editor, survives a restart, and Restore default layout resets it', async ({ home, launch }) => {
  {
    const { app, close } = await launch();
    await openProjectChat(app, home.project);
    const shell = await shellPage(app);
    await toggleTerminal(app);
    await expect(shell.getByTestId('terminal-pane')).toBeVisible();
    // Showing the hidden pane with no terminal starts one in the current project.
    await expect(shell.getByTestId('terminal-view')).toHaveAttribute('data-status', 'running');
    // The grid's tracks glide open; the grip is measured once they rest.
    await settled(shell);

    // Pointer tracking across the shell to overlay handoff: the zone under the shell's pointer lights up in the overlay.
    expect(await dragPane(app, shell, 'terminal', { x: 0.8, y: 0.3 })).toBe('side');
    await expect.poll(() => slots(app)).toEqual({ main: 'chat', side: 'terminal', bottom: 'editor' });
    await expect(shell.getByTestId('grid-pane-terminal')).toHaveAttribute('data-slot', 'side');
    await expect(shell.getByTestId('grid-pane-editor')).toHaveAttribute('data-slot', 'bottom');
    await expect(shell.getByRole('status').filter({ hasText: 'Moved terminal to right side' })).toBeAttached();
    await close();
  }
  const { app } = await launch();
  const shell = await shellPage(app);
  await expect.poll(() => slots(app)).toEqual({ main: 'chat', side: 'terminal', bottom: 'editor' });
  await expect(shell.getByTestId('grid-pane-terminal')).toHaveAttribute('data-slot', 'side');

  const overlay = await openSettingsModal(app, 'appearance');
  await settingsRow(overlay, 'restore-default-layout').getByRole('button').click();
  await expect.poll(async () => (await shellState(app)).layout.grid).toEqual(DEFAULT_GRID_LAYOUT);
});

test('a drag released outside every zone, or cancelled with Escape, moves nothing', async ({ home, launch }) => {
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  const before = await slots(app);
  const grip = (await shell.getByTestId('pane-grip-editor').boundingBox())!;
  const overlay = await overlayPage(app);
  await shell.mouse.move(grip.x + 4, grip.y + 4);
  await shell.mouse.down();
  await shell.mouse.move(grip.x + 20, grip.y + 20, { steps: 3 });
  await expect(overlay.getByTestId('drop-zones')).toBeVisible();
  await overlay.keyboard.press('Escape');
  await expect(overlay.getByTestId('drop-zones')).toBeHidden();
  await shell.mouse.up();
  expect(await slots(app)).toEqual(before);

  // Released over the sidebar, outside the grid: no zone is hot and the overlay answers none.
  await shell.mouse.move(grip.x + 4, grip.y + 4);
  await shell.mouse.down();
  await shell.mouse.move(grip.x + 20, grip.y + 20, { steps: 3 });
  await expect(overlay.getByTestId('drop-zones')).toBeVisible();
  const sidebar = (await shell.getByTestId('sidebar').boundingBox())!;
  await shell.mouse.move(sidebar.x + sidebar.width / 2, sidebar.y + sidebar.height / 2, { steps: 8 });
  await expect(overlay.getByTestId('drop-zones-ghost')).toBeVisible();
  await expect(overlay.getByTestId('drop-zones')).not.toHaveAttribute('data-hot');
  await shell.mouse.up();
  await expect(overlay.getByTestId('drop-zones')).toBeHidden();
  expect(await slots(app)).toEqual(before);
  await expect(shell.getByTestId('grid-pane-editor')).not.toHaveClass(/grid-pane-dragging/);
});

test('the Move to menu in a pane header moves it by keyboard, and the side and bottom sashes clamp to their limits', async ({ home, launch }) => {
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await shell.getByTestId('pane-grip-editor').focus();
  await shell.keyboard.press('Enter');
  const overlay = await overlayPage(app);
  await expect(overlayMenu(overlay)).toBeVisible();
  await expect(overlay.locator('[data-menu-item][data-item-id="side"]')).toHaveAttribute('aria-disabled', 'true');
  await chooseMenuItem(app, 'bottom');
  await expect.poll(() => slots(app)).toEqual({ main: 'chat', side: 'terminal', bottom: 'editor' });
  // The terminal stays hidden, so the editor in the bottom slot shares the grid with the chat only.
  await expect(shell.getByTestId('sash-bottom')).toBeVisible();
  await expect(shell.getByTestId('sash-side')).toHaveCount(0);

  // Every slot has the same minimum: End leaves the slot across the sash its minimum, the chat's slot included.
  const sash = shell.getByTestId('sash-bottom');
  await sash.focus();
  await shell.keyboard.press('End');
  const gridBox = (await shell.getByTestId('layout-grid').boundingBox())!;
  await expect.poll(async () => Math.abs((await shellState(app)).layout.grid.bottomHeight - (gridBox.height - 5 - 120))).toBeLessThanOrEqual(1);
  await settled(shell);
  expect(Math.abs((await shell.getByTestId('grid-pane-chat').boundingBox())!.height - 120)).toBeLessThanOrEqual(1);
  await shell.keyboard.press('Home');
  await expect.poll(async () => (await shellState(app)).layout.grid.bottomHeight).toBe(120);

  await shell.getByTestId('pane-grip-editor').focus();
  await shell.keyboard.press('Enter');
  await chooseMenuItem(app, 'side');
  const side = shell.getByTestId('sash-side');
  await side.focus();
  await shell.keyboard.press('Home');
  await expect.poll(async () => (await shellState(app)).layout.grid.sideWidth).toBe(300);
  await shell.keyboard.press('End');
  const gridWidth = (await shell.getByTestId('layout-grid').boundingBox())!.width;
  await expect.poll(async () => Math.abs((await shellState(app)).layout.grid.sideWidth - (gridWidth - 5 - 300))).toBeLessThanOrEqual(1);
  await settled(shell);
  expect(Math.abs((await shell.getByTestId('grid-pane-chat').boundingBox())!.width - 300)).toBeLessThanOrEqual(1);
});

/** Drags a sash by `dx`, `dy` with the mouse and waits out the tracks' glide. */
async function dragSash(shell: Page, testId: string, dx: number, dy: number): Promise<void> {
  const box = (await shell.getByTestId(testId).boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await shell.mouse.move(x, y);
  await shell.mouse.down();
  await shell.mouse.move(x + dx, y + dy, { steps: 6 });
  await shell.mouse.up();
  await settled(shell);
}

test('a click on the open tab folds the dock and gives its room to Chats; another click, or the chevron, unfolds it; arrows move between tabs and Enter opens one; the fold survives a restart', async ({ foreground: _foreground, launch }) => {
  {
    const { app, close } = await launch();
    const shell = await shellPage(app);
    await expect(toolTab(shell, 'files')).toHaveAttribute('aria-selected', 'true');
    await expect(toolTab(shell, 'files')).toHaveAttribute('aria-expanded', 'true');
    await expect(toolPane(shell, 'files')).toBeVisible();
    // the open pane is its tab's tab panel
    await expect(toolPane(shell, 'files')).toHaveAttribute('role', 'tabpanel');
    await expect(toolPane(shell, 'files')).toHaveAccessibleName('Files');
    await settled(shell);
    const chats = async (): Promise<number> => Math.round((await shell.getByTestId('sidebar-chats').boundingBox())!.height);
    const unfoldedChats = await chats();

    await toolTab(shell, 'files').click();
    await expect(toolPane(shell, 'files')).toBeHidden();
    await expect(shell.getByTestId('tools-dock')).toHaveAttribute('data-folded', 'true');
    await expect(unfoldTools(shell)).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(async () => (await dockLayout(app)).folded).toBe(true);
    // the open tab stays the open one while folded, its pane collapsed
    await expect(toolTab(shell, 'files')).toHaveAttribute('aria-selected', 'true');
    await expect(toolTab(shell, 'files')).toHaveAttribute('aria-expanded', 'false');
    await settled(shell);
    expect(await chats()).toBeGreaterThan(unfoldedChats);
    await toolTab(shell, 'files').click();
    await expect(toolPane(shell, 'files')).toBeVisible();
    await expect.poll(async () => (await dockLayout(app)).folded).toBe(false);

    await foldTools(shell).click();
    await expect(toolPane(shell, 'files')).toBeHidden();
    await unfoldTools(shell).click();
    await expect(toolPane(shell, 'files')).toBeVisible();
    await expect(foldTools(shell)).toHaveAttribute('aria-expanded', 'true');

    // one tab stop: Right moves the focus without opening, Enter opens
    await toolTab(shell, 'files').focus();
    await shell.keyboard.press('ArrowRight');
    await expect(toolTab(shell, 'scm')).toBeFocused();
    await expect(toolTab(shell, 'files')).toHaveAttribute('aria-selected', 'true');
    await shell.keyboard.press('Enter');
    await expect(toolTab(shell, 'scm')).toHaveAttribute('aria-selected', 'true');
    await expect(toolPane(shell, 'scm')).toBeVisible();
    await expect(toolPane(shell, 'files')).toBeHidden();
    await shell.keyboard.press('ArrowLeft');
    await expect(toolTab(shell, 'files')).toBeFocused();
    await expect(toolTabs(shell).locator('[role="tab"][tabindex="0"]')).toHaveCount(1);

    await foldTools(shell).click();
    await expect.poll(async () => (await dockLayout(app)).folded).toBe(true);
    await close();
  }
  const { app } = await launch();
  const shell = await shellPage(app);
  await expect(toolTab(shell, 'scm')).toHaveAttribute('aria-selected', 'true');
  await expect(unfoldTools(shell)).toBeVisible();
  await expect(toolPane(shell, 'scm')).toBeHidden();
  expect(await dockLayout(app)).toMatchObject({ open: 'scm', folded: true });
  await unfoldTools(shell).click();
  await expect(toolPane(shell, 'scm')).toBeVisible();
});

test('Split below… stacks a tool under the open pane, its sash keeps it between 4rem and 24rem, the dock sash sizes the dock, and Unsplit gives its room back to the open pane', async ({ foreground: _foreground, launch }) => {
  const { app } = await launch();
  const shell = await shellPage(app);
  await expect(toolPane(shell, 'files')).toBeVisible();
  await settled(shell);
  const height = async (tool: ToolId): Promise<number> => Math.round((await toolPane(shell, tool).boundingBox())!.height);
  const alone = await height('files');

  // the open pane's Split below… lists the tools neither open nor split
  await splitBelowButton(shell, 'files').click();
  const overlay = await readyOverlay(app);
  await expect(overlayMenu(overlay)).toBeVisible();
  await expect.poll(() => overlayMenu(overlay).locator('[data-menu-item]').evaluateAll((items) => items.map((item) => item.getAttribute('data-item-id')))).toEqual(['scm', 'graph', 'repos', 'search']);
  await chooseMenuItem(app, 'search');
  await expect(toolPane(shell, 'search')).toBeVisible();
  await expect(toolPane(shell, 'search')).toHaveAttribute('data-pane', 'split');
  await expect(toolPane(shell, 'files')).toHaveAttribute('data-pane', 'open');
  await expect(toolTab(shell, 'files')).toHaveAttribute('aria-selected', 'true');
  await expect(toolTab(shell, 'search')).toHaveAttribute('aria-selected', 'false');
  await expect.poll(async () => (await dockLayout(app)).splits.map((split) => split.tool)).toEqual(['search']);
  await settled(shell);
  expect((await toolPane(shell, 'files').boundingBox())!.y).toBeLessThan((await toolPane(shell, 'search').boundingBox())!.y);
  expect(await height('files')).toBeLessThan(alone);

  // the split's sash: Home leaves it 4rem, End gives it at most 24rem, and main saves each size
  const sash = paneSash(shell, 'search');
  await sash.focus();
  await shell.keyboard.press('Home');
  await expect.poll(async () => (await dockLayout(app)).splits).toEqual([{ tool: 'search', size: MIN_PANE_SIZE }]);
  await expect(sash).toHaveAttribute('aria-valuenow', String(MIN_PANE_SIZE));
  await shell.keyboard.press('End');
  await expect.poll(async () => (await dockLayout(app)).splits[0]!.size).toBeGreaterThan(MIN_PANE_SIZE);
  expect((await dockLayout(app)).splits[0]!.size).toBeLessThanOrEqual(MAX_PANE_SIZE);
  await expect(sash).toHaveAttribute('aria-valuenow', String((await dockLayout(app)).splits[0]!.size));

  // the dock sash: dragged up, the dock's body grows by as much, and main saves it
  await settled(shell);
  const body = Number(await dockSash(shell).getAttribute('aria-valuenow'));
  const dockSashBox = (await dockSash(shell).boundingBox())!;
  await shell.mouse.move(dockSashBox.x + dockSashBox.width / 2, dockSashBox.y + dockSashBox.height / 2);
  await shell.mouse.down();
  await shell.mouse.move(dockSashBox.x + dockSashBox.width / 2, dockSashBox.y + dockSashBox.height / 2 - 40, { steps: 6 });
  await shell.mouse.up();
  await settled(shell);
  await expect.poll(async () => (await dockLayout(app)).height).toBe(body + 40);
  await expect(dockSash(shell)).toHaveAttribute('aria-valuenow', String(body + 40));

  // Unsplit: the pane's × takes it out, and Files fills the dock again
  const withSplit = await height('files');
  await unsplitButton(shell, 'search').click();
  await expect(toolPane(shell, 'search')).toBeHidden();
  await expect.poll(async () => (await dockLayout(app)).splits).toEqual([]);
  await settled(shell);
  expect(await height('files')).toBeGreaterThan(withSplit);
  await expect(splitBelowButton(shell, 'files')).toBeVisible();

  // the tab menu splits and unsplits too
  await splitTool(app, shell, 'graph');
  await expect.poll(async () => (await dockLayout(app)).splits.map((split) => split.tool)).toEqual(['graph']);
  await tabMenu(app, shell, 'graph', 'unsplit');
  await expect(toolPane(shell, 'graph')).toBeHidden();
  await expect.poll(async () => (await dockLayout(app)).splits).toEqual([]);
});

test('Tab follows the dock as drawn: from the open pane it goes on into the pane split below it, though that pane comes first in the page', async ({ launch }) => {
  const { app } = await launch();
  const shell = await shellPage(app);
  await openTool(shell, 'search');
  await splitTool(app, shell, 'files');
  await settled(shell);
  expect((await toolPane(shell, 'search').boundingBox())!.y).toBeLessThan((await toolPane(shell, 'files').boundingBox())!.y);
  expect(await shell.getByTestId('tools-dock-body').evaluate((body) => {
    const panes = [...body.querySelectorAll('section[data-dock-tool]')].map((pane) => pane.getAttribute('data-dock-tool'));
    return panes.indexOf('files') < panes.indexOf('search');
  })).toBe(true);

  // Shift+Tab from the split's first stop lands on the open pane's last; Tab from there comes back down
  await unsplitButton(shell, 'files').focus();
  await shell.keyboard.press('Shift+Tab');
  await expect(toolPane(shell, 'search').locator(':focus')).toHaveCount(1);
  await shell.keyboard.press('Tab');
  await expect(unsplitButton(shell, 'files')).toBeFocused();
});

test('Hide tab takes a tab out of the strip; More tools lists it with the tabs that do not fit and opens it again', async ({ foreground: _foreground, launch }) => {
  const { app } = await launch();
  const shell = await shellPage(app);
  await expect(toolPane(shell, 'files')).toBeVisible();
  // a local project has no Ports, so nothing is in More tools yet
  await expect(moreTools(shell)).toHaveCount(0);

  await tabMenu(app, shell, 'graph', 'hide');
  await expect(toolTab(shell, 'graph')).toHaveCount(0);
  await expect.poll(async () => (await dockLayout(app)).hidden).toEqual(['graph']);
  await expect(moreTools(shell)).toHaveAccessibleName('+1 more tool');
  await expect(moreTools(shell)).toHaveText(/^\s*\+1/);
  await moreTools(shell).click();
  const overlay = await readyOverlay(app);
  await expect(overlayMenu(overlay)).toBeVisible();
  await expect(menuItem(overlay, 'graph')).toContainText('Graph (hidden)');
  await menuItem(overlay, 'graph').click();
  await expect(toolTab(shell, 'graph')).toHaveAttribute('aria-selected', 'true');
  await expect(toolPane(shell, 'graph')).toBeVisible();
  expect(await dockLayout(app)).toMatchObject({ open: 'graph', hidden: [] });
  await expect(moreTools(shell)).toHaveCount(0);

  // hiding the open tab opens the next tab after it
  await tabMenu(app, shell, 'graph', 'hide');
  await expect(toolTab(shell, 'repos')).toHaveAttribute('aria-selected', 'true');
  await expect(toolPane(shell, 'repos')).toBeVisible();
  expect(await dockLayout(app)).toMatchObject({ open: 'repos', hidden: ['graph'] });

  // in the narrowest sidebar at a larger font, More tools lists the hidden tab and every tab the strip has no room for
  await dragSash(shell, 'sidebar-sash', -400, 0);
  await shell.evaluate(() => document.documentElement.style.setProperty('--d-font-size', '16px'));
  await settled(shell);
  // the strip re-measures after a resize, so the tabs on screen and the count are read together
  let unshown: string[] = [];
  await expect.poll(async () => {
    const shown = await shownTabs(shell);
    unshown = ['files', 'scm', 'graph', 'repos', 'search'].filter((tool) => !shown.includes(tool));
    const count = (await moreTools(shell).allTextContents()).map((text) => text.trim());
    return count.length === 1 && count[0] === `+${unshown.length}` ? 'agrees' : `${count.join() || 'no button'} with ${unshown.join()} off the strip`;
  }).toBe('agrees');
  await moreTools(shell).click();
  await expect(overlayMenu(overlay)).toBeVisible();
  const listed = await overlayMenu(overlay).locator('[data-menu-item]').evaluateAll((items) => items.map((item) => item.getAttribute('data-item-id')));
  expect([...listed].sort()).toEqual([...unshown].sort());
  await overlay.keyboard.press('Escape');
  await expect(overlayMenu(overlay)).toHaveCount(0);
});

test('the tab menu moves a tab left and right and Reset order restores the default; a dragged tab lands where it is dropped; the order survives a restart', async ({ foreground: _foreground, launch }) => {
  const moved = ['repos', 'scm', 'graph', 'files', 'search', 'ports'];
  {
    const { app, close } = await launch();
    const shell = await shellPage(app);
    await expect(toolPane(shell, 'files')).toBeVisible();
    await tabMenu(app, shell, 'search', 'moveLeft');
    await expect.poll(() => shownTabs(shell)).toEqual(['files', 'scm', 'graph', 'search', 'repos']);
    await expect.poll(async () => (await dockLayout(app)).order).toEqual(['files', 'scm', 'graph', 'search', 'repos', 'ports']);
    await tabMenu(app, shell, 'files', 'moveRight');
    await expect.poll(() => shownTabs(shell)).toEqual(['scm', 'files', 'graph', 'search', 'repos']);
    // Shift+F10 on a focused tab opens its menu
    await toolTab(shell, 'files').focus();
    await shell.keyboard.press('Shift+F10');
    await chooseMenuItem(app, 'moveRight');
    await expect.poll(() => shownTabs(shell)).toEqual(['scm', 'graph', 'files', 'search', 'repos']);

    // Repos dragged onto the start of the first tab lands first
    await settled(shell);
    const from = (await toolTab(shell, 'repos').boundingBox())!;
    const to = (await toolTab(shell, 'scm').boundingBox())!;
    await shell.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await shell.mouse.down();
    await shell.mouse.move(to.x + 2, to.y + to.height / 2, { steps: 12 });
    await shell.mouse.up();
    await expect.poll(async () => (await dockLayout(app)).order).toEqual(moved);
    // the drop moves the tab without opening it
    await expect(toolTab(shell, 'files')).toHaveAttribute('aria-selected', 'true');
    await close();
  }
  const { app } = await launch();
  const shell = await shellPage(app);
  expect((await dockLayout(app)).order).toEqual(moved);
  await expect.poll(() => shownTabs(shell)).toEqual(moved.filter((tool) => tool !== 'ports'));
  await tabMenu(app, shell, 'graph', 'resetOrder');
  await expect.poll(() => shownTabs(shell)).toEqual(['files', 'scm', 'graph', 'repos', 'search']);
  expect((await dockLayout(app)).order).toEqual([...TOOL_IDS]);
});

test('Restore default layout gives the dock Files open, unfolded, with no splits, no hidden tab and the default order', async ({ foreground: _foreground, home, launch }) => {
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openTool(shell, 'search');
  await splitTool(app, shell, 'graph');
  await tabMenu(app, shell, 'repos', 'hide');
  await tabMenu(app, shell, 'scm', 'moveLeft');
  await foldTools(shell).click();
  await expect.poll(() => dockLayout(app)).not.toEqual(DEFAULT_DOCK_LAYOUT);

  const overlay = await openSettingsModal(app, 'appearance');
  await settingsRow(overlay, 'restore-default-layout').getByRole('button').click();
  await expect.poll(() => dockLayout(app)).toEqual(DEFAULT_DOCK_LAYOUT);
  await closeSettingsModal(overlay);
  await expect(toolTab(shell, 'files')).toHaveAttribute('aria-selected', 'true');
  await expect(toolPane(shell, 'files')).toBeVisible();
  await expect(toolPane(shell, 'graph')).toBeHidden();
  await expect(shell.getByTestId('tool-pane-unsplit')).toHaveCount(0);
  await expect.poll(() => shownTabs(shell)).toEqual(['files', 'scm', 'graph', 'repos', 'search']);
});

test('a sash drag keeps the size it was released at through later state pushes, and main saves it', async ({ home, launch }) => {
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await setContentSize(app, 1400, 900);
  await settled(shell);
  const size = async (pane: string, axis: 'width' | 'height'): Promise<number> => Math.round((await shell.getByTestId(pane).boundingBox())![axis]);

  const width = await size('grid-pane-editor', 'width');
  await dragSash(shell, 'sash-side', 120, 0);
  expect(await size('grid-pane-editor', 'width')).toBe(width - 120);
  await expect.poll(async () => (await shellState(app)).layout.grid.sideWidth).toBe(width - 120);

  // Showing the terminal is a state push from main; the side pane keeps the dragged width.
  await toggleTerminal(app);
  await expect(shell.getByTestId('sash-bottom')).toBeVisible();
  await settled(shell);
  expect(await size('grid-pane-editor', 'width')).toBe(width - 120);

  const height = await size('grid-pane-terminal', 'height');
  await dragSash(shell, 'sash-bottom', 0, -80);
  expect(await size('grid-pane-terminal', 'height')).toBe(height + 80);
  await expect.poll(async () => (await shellState(app)).layout.grid.bottomHeight).toBe(height + 80);
  expect(await size('grid-pane-editor', 'width')).toBe(width - 120);
});

test('the focus overlay fits the window content area with the reference insets at any window size, its header buttons all visible', async ({ home, launch }) => {
  fs.writeFileSync(path.join(home.project, 'wide.ts'), `export const wide = '${'x'.repeat(300)}';`);
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  expect(await openInEditor(app, { projectKey: await selectedProjectKey(app), relativePath: 'wide.ts' })).toMatchObject({ ok: true });
  await shell.getByTestId('editor-focus-toggle').click();
  await expect(shell.getByTestId('editor-pane')).toHaveAttribute('data-focus-overlay', 'on');
  // macOS keeps a window inside the screen's work area, so no height may exceed it (679 px on the macOS runner).
  const workHeight = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workArea.height);
  const sizes: ReadonlyArray<readonly [number, number]> = [[1100, Math.min(700, workHeight)], [1700, Math.min(1000, workHeight)]];
  for (const [width, height] of sizes) {
    await setContentSize(app, width, height);
    await settled(shell);
    await expect.poll(() => shell.evaluate(() => [window.innerWidth, window.innerHeight])).toEqual([width, height]);
    const pane = (await shell.getByTestId('editor-pane').boundingBox())!;
    // The reference's inset: 56px top, 64px at each side, 40px at the bottom.
    expect(Math.round(pane.x)).toBe(64);
    expect(Math.round(pane.y)).toBe(56);
    expect(Math.round(width - (pane.x + pane.width))).toBe(64);
    expect(Math.round(height - (pane.y + pane.height))).toBe(40);
    await expect(shell.getByTestId('editor-close-pane')).toBeInViewport({ ratio: 1 });
    const close = (await shell.getByTestId('editor-close-pane').boundingBox())!;
    expect(close.x + close.width).toBeLessThanOrEqual(pane.x + pane.width);
    // The active tab keeps its accent bar in the expanded pane.
    await expect.poll(async () => {
      const { row, accent } = await activeTabTopRow(app);
      return row.filter((pixel) => pixel.every((value, i) => Math.abs(value - accent[i]!) <= 6)).length;
    }).toBeGreaterThan(20);
  }
  await shell.keyboard.press('Escape');
  await expect(shell.getByTestId('editor-pane')).not.toHaveAttribute('data-focus-overlay', 'on');
});

test('tool actions show on hover or keyboard focus as the open tab and as a split, a split\'s title reads in full at rest, and they show always with Always show tool actions', async ({ foreground: _foreground, home, launch }) => {
  await initRepo(home, home.project);
  const { app } = await launch();
  const shell = await openScmProject(app, home.project);
  const actions = scmSection(shell).getByTestId('sidebar-section-actions');
  const header = scmSection(shell).getByTestId('sidebar-section-header');
  // the pointer away from the sidebar and focus elsewhere
  const away = async (): Promise<void> => {
    await shell.mouse.move(1200, 600);
    await shell.locator('body').evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  };

  for (const place of ['open', 'split'] as const) {
    if (place === 'split') {
      await openTool(shell, 'files');
      await splitTool(app, shell, 'scm');
      await away();
      const title = scmSection(shell).getByTestId('sidebar-section-title');
      await expect(title).toHaveText('Changes');
      expect(await title.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    }
    await expect(scmSection(shell)).toHaveAttribute('data-pane', place);
    await away();
    await expect(actions).toBeHidden();

    await header.hover();
    await expect(actions).toBeVisible();
    await expect(scmSection(shell).getByTestId('scm-more-actions')).toBeVisible();
    await away();
    await expect(actions).toBeHidden();

    // the keyboard: Tab into the header lands on Split below… or Unsplit first, which shows them, then reaches the first
    await away();
    await (place === 'open' ? splitBelowButton(shell, 'scm') : unsplitButton(shell, 'scm')).focus();
    await expect(actions).toBeVisible();
    await shell.keyboard.press('Tab');
    await expect(scmSection(shell).getByTestId('scm-view-mode')).toBeFocused();
  }

  // Settings › Appearance › Always show tool actions: shown at rest while on, on the open pane and the split alike
  const settings = await openSettingsModal(app, 'appearance');
  const row = settingsRow(settings, 'damocles.desktop.sidebar.alwaysShowHeaderActions');
  await expect(row).toContainText('Always show tool actions');
  await row.getByRole('switch').click();
  await closeSettingsModal(settings);
  await away();
  await expect(actions).toBeVisible();
  await expect(shell.getByTestId('files-section').getByTestId('sidebar-section-actions')).toBeVisible();
  const again = await openSettingsModal(app, 'appearance');
  await settingsRow(again, 'damocles.desktop.sidebar.alwaysShowHeaderActions').getByRole('switch').click();
  await closeSettingsModal(again);
  await away();
  await expect(actions).toBeHidden();
  // hovering the pane still shows them
  await sectionAction(shell, 'scm-refresh');
});

test('in a narrow sidebar a split pane without a chip keeps its title actions beside its title, which gives way to them', async ({ foreground: _foreground, home, launch }) => {
  await initRepo(home, home.project);
  const { app } = await launch();
  const shell = await openScmProject(app, home.project);
  await openTool(shell, 'files');
  await splitTool(app, shell, 'scm');
  await dragSash(shell, 'sidebar-sash', -400, 0);
  const header = scmSection(shell).getByTestId('sidebar-section-header');
  await header.hover();
  const actions = scmSection(shell).getByTestId('sidebar-section-actions');
  await expect(actions).toBeVisible();
  await settled(shell);
  const title = await paneHeading(shell, 'scm').boundingBox();
  const bar = await actions.boundingBox();
  expect(title!.x + title!.width).toBeLessThanOrEqual(bar!.x + 0.5);
});

test('keyboard focus on the New split button shows a whole focus ring on New and on its chevron', async ({ launch }) => {
  const { app } = await launch();
  const shell = await shellPage(app);
  await settled(shell);
  // The shadcn Button draws focus as a 2px ring past a 2px offset; no box with clipped overflow may cut into that reach.
  const ringShown = (testId: string): Promise<boolean> => shell.getByTestId(testId).evaluate((button) => {
    if (!button.matches(':focus-visible') || getComputedStyle(button).boxShadow === 'none') return false;
    const reach = 4;
    const rect = button.getBoundingClientRect();
    for (let node = button.parentElement; node && node !== document.body; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.overflowX === 'visible' && style.overflowY === 'visible') continue;
      const box = node.getBoundingClientRect();
      if (rect.left - reach < box.left || rect.top - reach < box.top || rect.right + reach > box.right || rect.bottom + reach > box.bottom) return false;
    }
    return true;
  });
  // the project header's split button comes just before the chat list bar's checked grouping radio in the tab order
  await shell.getByRole('radiogroup', { name: 'Group chats by' }).getByRole('radio', { checked: true }).focus();
  await shell.keyboard.press('Shift+Tab');
  await expect(shell.getByTestId('new-chat-options')).toBeFocused();
  expect(await ringShown('new-chat-options')).toBe(true);
  await shell.keyboard.press('Shift+Tab');
  await expect(shell.getByTestId('new-chat')).toBeFocused();
  expect(await ringShown('new-chat')).toBe(true);
});
