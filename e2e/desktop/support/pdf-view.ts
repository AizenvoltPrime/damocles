import type { ElectronApplication, Page } from '@playwright/test';
import type { ShellPdfViewer } from '../../../src/desktop/preload/shell-channels';
import { activeTab, openInEditor } from './editor';
import { expect } from './fixtures';
import { macKeySequence } from './mac-key-event';
import { inViewer, VIEWER_SCHEME, viewerViews } from './media';
import { onMainWindow, OVERLAY_URL, overlayPage, pressKeys, selectedProjectKey } from './shell';

// The PDF tab from the specs' side: the shell's state of it, and real input to its isolated view. Main grants a link its
// gesture only for input it saw (before-mouse-event, before-input-event), which Playwright's own clicks and keys never are.

export async function openPdf(app: ElectronApplication, relativePath: string): Promise<void> {
  expect(await openInEditor(app, { projectKey: await selectedProjectKey(app), relativePath })).toMatchObject({ ok: true });
  await expect.poll(async () => (await activeTab(app))?.kind).toBe('pdf');
}

export async function pdfViewer(app: ElectronApplication): Promise<ShellPdfViewer | undefined> {
  const viewer = (await activeTab(app))?.viewer;
  return viewer?.kind === 'pdf' ? viewer : undefined;
}

export async function untilPdf(app: ElectronApplication, expected: Partial<ShellPdfViewer>): Promise<void> {
  await expect.poll(async () => {
    const viewer = await pdfViewer(app);
    return viewer === undefined ? undefined : Object.fromEntries(Object.keys(expected).map((key) => [key, viewer[key as keyof ShellPdfViewer]]));
  }, { timeout: 60_000 }).toEqual(expected);
}

/** Waits until pdf.js shows page `page`'s annotation layer, so its links are in the view; pdf.js hides it while it redraws the page. */
export async function annotationsShown(app: ElectronApplication, page: number): Promise<void> {
  await expect.poll(() => inViewer<boolean>(app, `document.querySelector('.page[data-page-number="${page}"] .annotationLayer:not([hidden])') !== null`), { timeout: 30_000 }).toBe(true);
}

/**
 * Clicks the middle of the element `selector` names in the shown view, with input main sees as a user's click. As a real
 * click on the native view does, it focuses the view first: main clears a view's click on blur, so focus still settling from
 * the overlay would take the click back. The point is read once pdf.js left the element where it is for two frames, since a
 * redraw of the annotation layer moves or replaces its links.
 */
export async function clickInView(app: ElectronApplication, selector: string): Promise<void> {
  await onMainWindow(app, ({ electron: { WebContentsView }, window }, scheme) => {
    const view = window.contentView.children.find((child) => child instanceof WebContentsView && child.getVisible() && child.webContents.getURL().startsWith(scheme)) as Electron.WebContentsView;
    view.webContents.focus();
  }, VIEWER_SCHEME);
  await expect.poll(() => app.evaluate(({ webContents }, scheme) => webContents.getFocusedWebContents()?.getURL().startsWith(scheme) === true, VIEWER_SCHEME)).toBe(true);
  const point = await inViewer<{ x: number; y: number } | null>(app, `(async () => {
    const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    let last = '';
    // about two seconds of frames; a link still moving after that is reported as missing
    for (let tries = 0; tries < 120; tries += 1) {
      const element = document.querySelector(${JSON.stringify(selector)});
      if (!element) return null;
      element.scrollIntoView({ block: 'center' });
      await frame();
      await frame();
      const rect = element.getBoundingClientRect();
      const layer = element.closest('.annotationLayer');
      const where = [rect.left, rect.top, rect.width, rect.height].join();
      if (element.isConnected && (layer === null || !layer.hidden) && rect.width > 0 && where === last) return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
      last = where;
    }
  })()`);
  if (!point) throw new Error(`no ${selector} in the view`);
  await onMainWindow(app, ({ electron: { WebContentsView }, window }, [scheme, at]) => {
    const view = window.contentView.children.find((child) => child instanceof WebContentsView && child.getVisible() && child.webContents.getURL().startsWith(scheme)) as Electron.WebContentsView;
    view.webContents.sendInputEvent({ type: 'mouseDown', x: at.x, y: at.y, button: 'left', clickCount: 1 });
    view.webContents.sendInputEvent({ type: 'mouseUp', x: at.x, y: at.y, button: 'left', clickCount: 1 });
  }, [VIEWER_SCHEME, point] as const);
}

/**
 * Sends a key to the shown view as a user's key, after focusing it. On macOS it goes through the window server (pressKeys),
 * since an application menu accelerator such as Cmd+0 never runs for sendInputEvent's keys there; elsewhere sendInputEvent
 * also sends Enter's char, which activates a focused link.
 */
export async function keyInView(app: ElectronApplication, keyCode: string, modifiers: Array<'control' | 'shift' | 'alt' | 'meta'> = []): Promise<void> {
  // throws on every platform for a key the macOS table lacks, so a run elsewhere catches it before macOS CI does
  macKeySequence(keyCode, modifiers);
  if (process.platform === 'darwin') {
    const url = (await viewerViews(app)).find((view) => view.visible)?.url;
    if (url === undefined) throw new Error('no viewer view shows');
    await pressKeys(app, url, keyCode, modifiers);
    return;
  }
  await onMainWindow(app, ({ electron: { WebContentsView }, window }, [scheme, key, mods]) => {
    const view = window.contentView.children.find((child) => child instanceof WebContentsView && child.getVisible() && child.webContents.getURL().startsWith(scheme)) as Electron.WebContentsView;
    view.webContents.focus();
    view.webContents.sendInputEvent({ type: 'keyDown', keyCode: key, modifiers: mods });
    if (key === 'Enter') view.webContents.sendInputEvent({ type: 'char', keyCode: '\r', modifiers: mods });
    view.webContents.sendInputEvent({ type: 'keyUp', keyCode: key, modifiers: mods });
  }, [VIEWER_SCHEME, keyCode, modifiers] as const);
}

/** Records shell.openExternal in main, which http, https and mailto addresses open through, instead of opening anything. */
export async function recordOpens(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ shell }) => {
    const g = globalThis as unknown as { __e2eOpened: string[] };
    g.__e2eOpened = [];
    shell.openExternal = ((url: string) => {
      g.__e2eOpened.push(url);
      return Promise.resolve();
    }) as typeof shell.openExternal;
  });
}

export const opened = (app: ElectronApplication): Promise<string[]> => app.evaluate(() => (globalThis as unknown as { __e2eOpened: string[] }).__e2eOpened);

/**
 * Waits until main has the link question's answer and the overlay gave focus back. The dialog leaves the accessibility tree as
 * its exit starts but answers main only once the exit ended, and until then main refuses the view's next link as one asked
 * about; main hides the overlay view in the same task that takes the answer. A click sent while focus still moves out of the
 * overlay would grant nothing, since main clears the view's click as the view loses focus.
 */
export async function questionClosed(app: ElectronApplication, overlay: Page): Promise<void> {
  await expect(overlay.getByRole('alertdialog')).toHaveCount(0);
  await expect.poll(() => onMainWindow(app, ({ electron: { WebContentsView }, window }, url) => window.contentView.children
    .some((child) => child instanceof WebContentsView && !child.webContents.isDestroyed() && child.getVisible() && child.webContents.getURL() === url), OVERLAY_URL), { message: 'main took the answer and hid the overlay' }).toBe(false);
  await expect.poll(() => app.evaluate(({ webContents }, url) => webContents.getFocusedWebContents()?.getURL() === url, OVERLAY_URL)).toBe(false);
}

/** The link confirmation in the overlay, named as the design names it. */
export const linkDialog = (overlay: Page, fileName: string) => overlay.getByRole('alertdialog', { name: `Open this address from ${fileName}?`, exact: true });

/** Clicks a toolbar action, which sits in the toolbar, or in More actions where the pane is under 40rem wide. */
export async function toolbarAction(app: ElectronApplication, shell: Page, name: 'Rotate' | 'Find' | 'Print…' | 'Save a copy…' | 'Save a copy on this computer…'): Promise<void> {
  const button = shell.getByRole('button', { name, exact: true });
  if (await button.isVisible()) {
    await button.click();
    return;
  }
  await shell.getByRole('button', { name: 'More actions', exact: true }).click();
  await (await overlayPage(app)).getByRole('menu', { name: 'More actions', exact: true }).getByRole('menuitem', { name }).click();
}
