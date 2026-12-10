import type { ElectronApplication, Page } from '@playwright/test';
import { SHELL_URL, shellPage } from '../../desktop/support/shell';
import { expect } from './remote';

// The title bar's sidebar button's own calls, which an overlay over the window does not stop.
async function setSidebar(of: ElectronApplication | Page, visible: boolean): Promise<void> {
  const shell = 'windows' in of ? await shellPage(of) : of.context().pages().find((page) => page.url() === SHELL_URL);
  if (!shell) throw new Error('no shell page beside this page');
  const shown = (): Promise<boolean> => shell.evaluate(async () => (await window.damoclesShell!.getState()).layout.sidebarVisible);
  if ((await shown()) !== visible) {
    await shell.evaluate(() => window.damoclesShell!.toggleSidebar());
    await expect.poll(shown).toBe(visible);
  }
  // the slide (SidebarFrame.vue) outlives the flag, and the panes beside it take every width in between until it rests
  await expect.poll(() => shell.getByTestId('sidebar').evaluate((nav: HTMLElement, open) => nav.getAnimations().length === 0
    && Math.abs(parseFloat(getComputedStyle(nav).marginLeft) + (open ? 0 : parseFloat(nav.style.width))) < 0.5, visible)).toBe(true);
}

/**
 * Hides the sidebar, so the selected project's host is named by the banner above the chat (the chat page's, the gutter's strip,
 * the placeholder's) rather than by the sidebar's notices card, which names it alone while the sidebar is shown. `of`: the app,
 * or any of its pages.
 */
export const hideSidebar = (of: ElectronApplication | Page): Promise<void> => setSidebar(of, false);

/** Shows the sidebar again, for a step that uses the rail, the header or its notices card. */
export const showSidebar = (of: ElectronApplication | Page): Promise<void> => setSidebar(of, true);
