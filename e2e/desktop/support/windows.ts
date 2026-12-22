import type { ElectronApplication } from '@playwright/test';

// A closing window stays listed after its page is destroyed, when reading that page throws: ask isDestroyed() before anything else.

/** A BrowserWindow whose page is alive, as main has it. */
export interface LiveWindow {
  // its page's webContents id
  readonly id: number;
  readonly url: string;
  readonly visible: boolean;
  readonly offscreen: boolean;
  readonly bounds: Electron.Rectangle;
}

/** Every BrowserWindow whose page is alive, the theme renderer's offscreen one included: filter by what the caller means. */
export function liveWindows(app: ElectronApplication): Promise<LiveWindow[]> {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
    .filter((window) => !window.webContents.isDestroyed())
    .map((window) => ({
      id: window.webContents.id,
      url: window.webContents.getURL(),
      visible: window.isVisible(),
      offscreen: window.webContents.isOffscreen(),
      bounds: window.getBounds(),
    })));
}

/**
 * Closes the app's window whose page URL starts with urlPrefix and waits until it is gone. Never destroy(): an evaluate can run
 * inside that window's compositor frame, where destroying it fails Chromium's CHECK(!inside_main_frame_) (crbug.com/895883).
 */
export async function closeWindowAt(app: ElectronApplication, urlPrefix: string): Promise<void> {
  await app.evaluate(({ BrowserWindow }, target) => new Promise<void>((resolve) => {
    const win = BrowserWindow.getAllWindows().find((each) => !each.webContents.isDestroyed() && each.webContents.getURL().startsWith(target));
    if (!win) return resolve();
    win.once('closed', () => resolve());
    win.close();
  }), urlPrefix);
}

/** A view that shows a page and the window that holds it, with the electron module; neither when no live view shows it. */
export type PageView = { readonly electron: typeof import('electron') } & (
  | { readonly window: Electron.BaseWindow; readonly view: Electron.WebContentsView }
  | { readonly window: undefined; readonly view: undefined }
);

/** Runs `fn` in main on the child view of any window whose page is at `url`. Like app.evaluate's function, `fn` is serialized and closes over nothing. */
export async function onPageView<R, A = undefined>(app: ElectronApplication, url: string, fn: (shown: PageView, arg: A) => R | Promise<R>, arg?: A): Promise<R> {
  const shown = await app.evaluateHandle((electron, target): PageView => {
    for (const window of electron.BaseWindow.getAllWindows()) {
      const view = (window.contentView.children as Electron.WebContentsView[]).find(({ webContents }) => webContents && !webContents.isDestroyed() && webContents.getURL() === target);
      if (view) return { electron, window, view };
    }
    return { electron, window: undefined, view: undefined };
  }, url);
  try {
    // Playwright types the argument as its unboxed form, which a plain A is, so the call checks against A at the signature above
    return (await shown.evaluate(fn as never, arg as never)) as R;
  } finally {
    await shown.dispose();
  }
}
