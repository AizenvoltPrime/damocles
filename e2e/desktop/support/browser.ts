import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { expect, type ElectronApplication, type Page } from '@playwright/test';
import type { ShellEditorTab } from '../../../src/desktop/preload/shell-channels';
import { editorState } from './editor';
import { setContentSize } from './settings';
import { onMainWindow, shellPage } from './shell';
import { clickMenu, postFromWebview } from './ui';

// System-wide installs only: the app runs on the hermetic home, so a per-user Chrome under the runner's profile is invisible to it.
export function systemChrome(): string | undefined {
  const candidates = process.platform === 'win32'
    ? [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)']].flatMap((root) => (root ? [
      path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ] : []))
    : process.platform === 'darwin'
      ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge']
      : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  return candidates.find((candidate) => fs.existsSync(candidate));
}

/** The Windows program folders, which the browser launcher needs to find an installed Chrome by channel. */
export function chromeEnv(): Record<string, string> {
  return Object.fromEntries(['PROGRAMFILES', 'PROGRAMFILES(X86)', 'ProgramW6432'].flatMap((key) => (process.env[key] ? [[key, process.env[key]!]] : [])));
}

export interface Site {
  readonly url: string;
  close(): Promise<void>;
}

/** A loopback site whose every path is a page titled by `titleOf(path)`, plus the routes in `extra`. */
export function startSite(titleOf: (pathname: string) => string, extra: Record<string, (res: http.ServerResponse) => void> = {}): Promise<Site> {
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://x').pathname;
    const route = extra[pathname];
    if (route) {
      route(res);
      return;
    }
    const title = titleOf(pathname).replace(/[<&]/g, '');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><title>${title}</title><body style="margin:0;font:16px sans-serif"><h1 style="margin:24px">${title}</h1><button id="target" style="margin:24px;width:240px;height:120px">Pick me</button></body>`);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => {
          server.closeAllConnections();
          server.close(() => done());
        }),
      });
    });
  });
}

export type BrowserEditorTab = ShellEditorTab & { readonly browser: NonNullable<ShellEditorTab['browser']> };

/** The selected chat's page tabs, in tab order, as main publishes them to the editor. */
export async function browserTabs(app: ElectronApplication): Promise<BrowserEditorTab[]> {
  return (await editorState(app)).tabs.filter((tab): tab is BrowserEditorTab => tab.kind === 'browser');
}

/** The active editor tab's page, when a page tab is the active one. */
export async function activePageTab(app: ElectronApplication): Promise<BrowserEditorTab | undefined> {
  const state = await editorState(app);
  return (await browserTabs(app)).find((tab) => tab.id === state.activeTabId);
}

// A cold Chrome profile can take well past the default expect timeout to launch.
export const PAGE_TIMEOUT = 90_000;

/**
 * Opens `url` as a page tab of the chat and types it into the tab's address field: the first page through the chat header's
 * open browser, later ones through New Browser Page, whose tab focuses its address field (the header shows the chat's
 * existing page).
 */
export async function openPage(app: ElectronApplication, tab: Page, url: string): Promise<void> {
  const before = (await browserTabs(app)).length;
  if (before === 0) await postFromWebview(tab, { type: 'openBrowser' });
  else await clickMenu(app, 'damocles.browser.newPage');
  await expect.poll(async () => (await browserTabs(app)).length, { timeout: PAGE_TIMEOUT }).toBe(before + 1);
  const address = (await shellPage(app)).getByTestId('browser-address');
  if (before > 0) await expect(address).toBeFocused();
  await address.fill(url);
  await address.press('Enter');
  await expect.poll(async () => (await browserTabs(app)).some((page) => page.browser.url === url && !page.browser.loading), { timeout: PAGE_TIMEOUT }).toBe(true);
}

export interface ViewInfo {
  readonly url: string;
  readonly bounds: { x: number; y: number; width: number; height: number };
  readonly visible: boolean;
  readonly focused: boolean;
}

/** Every native view of the window, bottom to top, with its bounds, visibility and keyboard focus. */
export async function windowViews(app: ElectronApplication): Promise<ViewInfo[]> {
  return onMainWindow(app, ({ electron: { WebContentsView }, window }) => window.contentView.children.flatMap((view) => {
    if (!(view instanceof WebContentsView)) return [];
    const contents = view.webContents;
    return [{ url: contents.getURL(), bounds: view.getBounds(), visible: view.getVisible(), focused: contents.isFocused() }];
  }));
}

/** What main sees keyboard focus in: 'shell' for the window's own page, a native view's URL, or undefined for neither. */
export async function focusedPage(app: ElectronApplication): Promise<string | undefined> {
  if (await onMainWindow(app, ({ window }) => window.webContents.isFocused())) return 'shell';
  return (await windowViews(app)).find((view) => view.focused)?.url;
}

export function viewOf(views: readonly ViewInfo[], urlPart: string): ViewInfo | undefined {
  return views.find((view) => view.url.includes(urlPart));
}

/** The page tab's view as a Playwright page; Playwright lists a view only once its first navigation commits, which can trail the tab's load. */
export async function pageViewOf(app: ElectronApplication, pageId: string): Promise<Page> {
  const isView = (page: Page): boolean => page.url().includes(`/panel/${pageId}/`);
  return app.windows().find(isView) ?? app.waitForEvent('window', { predicate: isView });
}

/** Resolves once every visible page view shows a screencast frame and has painted twice since. */
export async function pageFramesShown(app: ElectronApplication): Promise<void> {
  await expect.poll(() => onMainWindow(app, async ({ electron: { WebContentsView }, window }) => {
    const views = window.contentView.children.filter((view) => view instanceof WebContentsView && view.getVisible()) as Electron.WebContentsView[];
    // Only a page view has the screencast canvas, which stays hidden until the first frame is drawn on it.
    const shown = await Promise.all(views.map((view) => view.webContents.executeJavaScript(`(async () => {
      const screen = document.getElementById('screen');
      if (screen === null) return true;
      if (screen.style.display === 'none') return false;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return true;
    })()`) as Promise<boolean>));
    return shown.every(Boolean);
  }), { timeout: PAGE_TIMEOUT }).toBe(true);
}

/** A left click through Electron's native input path at a fraction of a page view's screencast canvas, which focuses that view. */
export async function clickPageCanvas(app: ElectronApplication, urlPart: string, fx: number, fy: number): Promise<void> {
  await app.evaluate(async ({ webContents }, [part, x, y]) => {
    const target = webContents.getAllWebContents().find((contents) => contents.getURL().includes(part));
    if (!target) throw new Error(`no page matching ${part}`);
    const rect = (await target.executeJavaScript(`(() => { const r = document.getElementById('screen').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })()`)) as { left: number; top: number; width: number; height: number };
    const at = { x: Math.round(rect.left + rect.width * x), y: Math.round(rect.top + rect.height * y) };
    target.focus();
    target.sendInputEvent({ type: 'mouseMove', ...at });
    target.sendInputEvent({ type: 'mouseDown', ...at, button: 'left', clickCount: 1 });
    target.sendInputEvent({ type: 'mouseUp', ...at, button: 'left', clickCount: 1 });
  }, [urlPart, fx, fy] as const);
}

/** Resizes the window's content area, as the user dragging its frame would. */
export async function setWindowContentSize(app: ElectronApplication, width: number, height: number): Promise<void> {
  await setContentSize(app, width, height);
}

/** Types `text` through Electron's native input path into whichever webContents has keyboard focus, as the OS would. */
export async function typeIntoFocused(app: ElectronApplication, text: string): Promise<void> {
  await app.evaluate(async ({ webContents }, chars) => {
    for (const char of chars) {
      const target = webContents.getFocusedWebContents();
      if (!target) throw new Error('no webContents has keyboard focus');
      target.sendInputEvent({ type: 'char', keyCode: char });
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
  }, text);
}

/**
 * Saves the window as the user sees it: the shell page with every visible native view painted over it at its bounds,
 * bottom to top. Composited in the shell page's own canvas, because capturePage sees one webContents at a time.
 */
export async function captureWindow(app: ElectronApplication, file: string): Promise<void> {
  const png = await onMainWindow(app, async ({ electron: { WebContentsView }, window: win }) => {
    const [width, height] = win.getContentSize() as [number, number];
    const layers = [{ data: (await win.webContents.capturePage()).toDataURL(), x: 0, y: 0, width, height }];
    for (const view of win.contentView.children) {
      if (!(view instanceof WebContentsView) || !view.getVisible()) continue;
      const bounds = view.getBounds();
      if (bounds.width === 0 || bounds.height === 0) continue;
      layers.push({ data: (await view.webContents.capturePage()).toDataURL(), ...bounds });
    }
    const script = `(async (layers, width, height) => {
      const scale = window.devicePixelRatio;
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      const context = canvas.getContext('2d');
      for (const layer of layers) {
        const image = new Image();
        image.src = layer.data;
        await image.decode();
        context.drawImage(image, layer.x * scale, layer.y * scale, layer.width * scale, layer.height * scale);
      }
      return canvas.toDataURL('image/png');
    })(${JSON.stringify(layers)}, ${width}, ${height})`;
    return (await win.webContents.executeJavaScript(script)) as string;
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(png.slice(png.indexOf(',') + 1), 'base64'));
}
