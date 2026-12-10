import { expect, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import type { ShellDockLayout, ToolId } from '../../../src/desktop/preload/shell-channels';
import { chooseMenuItem, overlayMenu, readyOverlay } from './overlay';
import { shellState } from './shell';
import { sidebar } from './shell-ui';
import { settledBox } from './ui';

// The sidebar's tools dock (en locale), as a user reaches it: a tab by its short label, a pane by its tool's title.

const TAB_LABELS: Readonly<Record<ToolId, string>> = { files: 'Files', scm: 'Changes', graph: 'Graph', repos: 'Repos', search: 'Search', ports: 'Ports' };
const PANE_TITLES: Readonly<Record<ToolId, string>> = { files: 'Files', scm: 'Source control', graph: 'Graph', repos: 'Repositories', search: 'Search', ports: 'Ports' };

export const toolTabs = (shell: Page): Locator => sidebar(shell).getByRole('tablist', { name: 'Tools' });
export const toolTab = (shell: Page, tool: ToolId): Locator => toolTabs(shell).getByRole('tab', { name: TAB_LABELS[tool], exact: true });
/** A tool's pane: the open one is its tab's tab panel, named by the tab; a split one is a region named by its title. */
export const toolPane = (shell: Page, tool: ToolId): Locator =>
  sidebar(shell).getByRole('tabpanel', { name: TAB_LABELS[tool], exact: true }).or(sidebar(shell).getByRole('region', { name: PANE_TITLES[tool], exact: true }));
/** The "+N" button, named "+1 more tool" or "+N more tools". */
export const moreTools = (shell: Page): Locator => sidebar(shell).getByRole('button', { name: /^\+\d+ more tools?$/ });
export const foldTools = (shell: Page): Locator => sidebar(shell).getByRole('button', { name: 'Fold tools', exact: true });
export const unfoldTools = (shell: Page): Locator => sidebar(shell).getByRole('button', { name: 'Unfold tools', exact: true });
/** A split pane's × in its header. */
export const unsplitButton = (shell: Page, tool: ToolId): Locator => toolPane(shell, tool).getByRole('button', { name: `Unsplit ${TAB_LABELS[tool]}`, exact: true });
/** The open pane's header button whose menu splits another tool below it. */
export const splitBelowButton = (shell: Page, tool: ToolId): Locator => toolPane(shell, tool).getByRole('button', { name: 'Split below…', exact: true });
/** A pane's heading: a split pane's visible title, the open pane's for headings navigation. */
export const paneHeading = (shell: Page, tool: ToolId): Locator => toolPane(shell, tool).getByTestId('tool-pane-heading');
export const dockSash = (shell: Page): Locator => sidebar(shell).getByRole('separator', { name: 'Resize tools', exact: true });
export const paneSash = (shell: Page, tool: ToolId): Locator => sidebar(shell).getByRole('separator', { name: `Resize ${TAB_LABELS[tool]}`, exact: true });

/** The dock as main holds it, from the shell's last whole report. */
export const dockLayout = async (app: ElectronApplication): Promise<ShellDockLayout> => (await shellState(app)).layout.dock;

/** The tools of the tabs on screen, start to end. */
export const shownTabs = (shell: Page): Promise<string[]> =>
  toolTabs(shell).getByRole('tab').evaluateAll((tabs) => tabs.filter((tab) => tab.checkVisibility()).map((tab) => tab.getAttribute('data-dock-tool')!));

/** Gives the tools dock every px the chat list can spare, unfolding it first, through its sash as the keyboard drives it. */
export async function growDock(shell: Page): Promise<void> {
  if (await unfoldTools(shell).isVisible()) await unfoldTools(shell).click();
  const sash = dockSash(shell);
  await sash.focus();
  await sash.press('End');
  await expect.poll(async () => (await sash.getAttribute('aria-valuenow')) === (await sash.getAttribute('aria-valuemax'))).toBe(true);
}

/** Moves the open dock's sash to its minimum, which gives the sections above it the room; its panes stay mounted. */
export async function shrinkDock(shell: Page): Promise<void> {
  const sash = dockSash(shell);
  await sash.focus();
  await sash.press('Home');
  await expect.poll(async () => (await sash.getAttribute('aria-valuenow')) === (await sash.getAttribute('aria-valuemin'))).toBe(true);
}

/** Clicks `control` once it is shown, enabled, done moving and the topmost element at its centre, as a user's click lands. */
async function clickSettled(control: Locator): Promise<void> {
  await expect(control).toBeVisible();
  await expect(control).toBeEnabled();
  await settledBox(control);
  await expect.poll(() => control.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return top !== null && element.contains(top);
  }), { message: 'nothing covers the control' }).toBe(true);
  await control.click();
}

/** Makes `tool` the open tab of an unfolded dock, as a click on its tab does, and waits for its pane. */
export async function openTool(shell: Page, tool: ToolId): Promise<Locator> {
  const tab = toolTab(shell, tool);
  // a click on the open tab folds the dock, so the open tab of a folded dock unfolds through the chevron
  if ((await tab.getAttribute('aria-selected')) !== 'true') await clickSettled(tab);
  else if (await unfoldTools(shell).isVisible()) await clickSettled(unfoldTools(shell));
  await expect(tab).toHaveAttribute('aria-selected', 'true');
  const pane = toolPane(shell, tool);
  await expect(pane).toBeVisible();
  return pane;
}

export type DockMenuItem = 'moveLeft' | 'moveRight' | 'resetOrder' | 'split' | 'unsplit' | 'hide' | 'fold';

/** Opens `tool`'s tab menu with a right click and chooses `item`. */
export async function tabMenu(app: ElectronApplication, shell: Page, tool: ToolId, item: DockMenuItem): Promise<void> {
  const overlay = await readyOverlay(app);
  // a menu answered a moment ago may still be playing its exit
  await expect(overlayMenu(overlay)).toHaveCount(0);
  await toolTab(shell, tool).click({ button: 'right' });
  await chooseMenuItem(app, item);
  await expect(overlayMenu(overlay)).toHaveCount(0);
}

/** Splits `tool` below the open pane through its tab menu and waits for both panes. */
export async function splitTool(app: ElectronApplication, shell: Page, tool: ToolId): Promise<Locator> {
  await tabMenu(app, shell, tool, 'split');
  const pane = toolPane(shell, tool);
  await expect(pane).toBeVisible();
  await expect(unsplitButton(shell, tool)).toBeAttached();
  return pane;
}
