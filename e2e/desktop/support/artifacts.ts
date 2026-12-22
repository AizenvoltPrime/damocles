import * as path from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { ARTIFACT_ALLOW_PROTECTION_MS } from '../../../src/desktop/preload/shell-channels';
import { ACTION_CALL_REFILL_PER_SECOND } from '../../../src/shared/artifact-page-api';
import { windowViews } from './browser';
import { chatIdOf, expect } from './fixtures';
import type { HermeticHome } from './hermetic';
import { openProjectChat } from './screenshots';
import { onMainWindow } from './shell';
import { chatInput, sendAndAwaitEcho } from './ui';

export const ARTIFACT_SCHEME = 'damocles-artifact:';

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits out the access bar's Allow protection; call it once the bar shows, since the protection runs from its showing. */
export const pastAllowProtection = (): Promise<void> => pause(ARTIFACT_ALLOW_PROTECTION_MS);

/** Waits until a view's action bucket, spent only by calls that already settled, holds `calls` calls again. */
export const actionCallsRefilled = (calls = 1): Promise<void> => pause((calls * 1000) / ACTION_CALL_REFILL_PER_SECOND);

/** Waits until the window has exactly one shown artifact view, and runs `code` in it as the page's own script would. */
export async function inArtifactView<T>(app: ElectronApplication, code: string): Promise<T> {
  let ran: { readonly value: T } | undefined;
  await expect.poll(async () => {
    ran = await onMainWindow(app, async ({ electron: { WebContentsView }, window }, [scheme, script]) => {
      const view = window.contentView.children.find((child) => child instanceof WebContentsView && child.getVisible() && child.webContents.getURL().startsWith(scheme)) as Electron.WebContentsView | undefined;
      return view ? { value: await (view.webContents.executeJavaScript(script, true) as Promise<T>) } : undefined;
    }, [ARTIFACT_SCHEME, code] as const);
    return ran !== undefined;
  }, { message: 'an artifact view is shown', timeout: 30_000 }).toBe(true);
  return ran!.value;
}

/** The live artifact page titled `title`: its URL, and whether main sees keyboard focus in it. */
export async function artifactPageOf(app: ElectronApplication, title: string): Promise<{ readonly url: string; readonly focused: boolean } | undefined> {
  return app.evaluate(({ webContents }, [scheme, name]) => {
    const page = webContents.getAllWebContents().find((contents) => !contents.isDestroyed() && contents.getURL().startsWith(scheme) && contents.getTitle() === name);
    return page && { url: page.getURL(), focused: page.isFocused() };
  }, [ARTIFACT_SCHEME, title] as const);
}

export const artifactViews = async (app: ElectronApplication): Promise<number> => (await windowViews(app)).filter((view) => view.url.startsWith(ARTIFACT_SCHEME)).length;
// A reload shows as a new performance.timeOrigin.
export const loadedAt = (app: ElectronApplication): Promise<number> => inArtifactView<number>(app, 'performance.timeOrigin');
export const tabStatus = (shell: Page): Locator => shell.getByTestId('artifact-tab');
export const artifactTabs = (shell: Page): Locator => shell.locator('[data-testid="editor-tab"][data-kind="artifact"]');

/** Opens a project chat whose session id names its artifact folder: the first echo turn saves the session. */
export async function chatWithSession(app: ElectronApplication, home: HermeticHome): Promise<{ tab: Page; folder: string }> {
  const tab = await openProjectChat(app, home.project);
  await sendAndAwaitEcho(tab, 'hello');
  const chatId = await chatIdOf(app, tab);
  return { tab, folder: path.join(home.damoclesDir, 'artifacts', chatId) };
}

export interface ArtifactProject {
  readonly key: string;
  readonly path: string;
  readonly name: string;
}

/** A meta.json as core writes it, for a fixture that seeds an artifact folder; the gallery lists rows newest `updatedAt` first. */
export function artifactMeta(project: ArtifactProject, chatId: string, title: string, updatedAt: Date): string {
  const at = updatedAt.toISOString();
  return JSON.stringify({ schemaVersion: 1, title, project, chatId, createdAt: at, updatedAt: at, grants: [] }, null, 2);
}

export const artifactPage = (title: string): string => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1></body></html>\n`;

/**
 * `pane`'s width once the layout grid stops moving it: no animation runs on the grid (its tracks' glide) or its children (a
 * pane's glide or fade), and two reads a poll interval apart agree, which also catches a glide that starts late. Never the
 * grid's subtree: pane content runs motion.css's endless spinners and pulses.
 */
async function settledWidth(shell: Page, pane: Locator): Promise<number> {
  const grid = shell.getByTestId('layout-grid');
  let width = Number.NaN;
  await expect.poll(async () => {
    const previous = width;
    width = (await pane.boundingBox())!.width;
    const gliding = await grid.evaluate((element) => [element, ...element.children].some((each) => each.getAnimations().some((animation) => animation.playState === 'running')));
    return width === previous && !gliding;
  }, { message: 'the layout grid stops resizing the pane' }).toBe(true);
  return width;
}

/** Drags the side sash until `pane` settles `width` px wide (within 12 px); the editor sits on either side of it. */
export async function paneWidth(shell: Page, pane: Locator, width: number): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await settledWidth(shell, pane);
    if (Math.abs(current - width) <= 12) return;
    const box = (await pane.boundingBox())!;
    const sash = (await shell.getByTestId('sash-side').boundingBox())!;
    const x = sash.x + sash.width / 2;
    const y = sash.y + sash.height / 2;
    const dx = box.x > sash.x ? current - width : width - current;
    await shell.mouse.move(x, y);
    await shell.mouse.down();
    await shell.mouse.move(x + dx, y, { steps: 6 });
    await shell.mouse.up();
  }
  expect(Math.abs((await settledWidth(shell, pane)) - width), `the pane settles ${width} px wide`).toBeLessThanOrEqual(12);
}

/**
 * A page whose next click anywhere but its download link runs the call the test queued (`queueCall`) and keeps how it
 * settled in `window.__results[slot]`: 'pending', `{value}` or `{error}` (the error's message).
 */
export const actionPage = (title: string): string => [
  '<!doctype html>',
  '<html lang="en">',
  `<head><meta charset="utf-8"><title>${title}</title></head>`,
  `<body style="min-height: 100vh; margin: 0"><h1 id="heading">${title}</h1><a id="dl" href="assets/data.json" download="data.json">Download</a>`,
  '<script>',
  'window.__results = {};',
  'document.addEventListener("click", (event) => {',
  '  const next = window.__next;',
  '  if (!next || event.target.id === "dl") return;',
  '  window.__next = undefined;',
  '  window.__results[next.slot] = "pending";',
  '  Promise.resolve().then(next.run).then((value) => { window.__results[next.slot] = { value: value ?? null }; }, (error) => { window.__results[next.slot] = { error: String(error && error.message) }; });',
  '});',
  '</script>',
  '</body></html>',
  '',
].join('\n');

export type CallOutcome = { readonly value: unknown } | { readonly error: string } | 'pending' | null;

/** Runs `code` in the artifact page titled `title`, shown or hidden behind a bar, as the page's own script would. */
export async function inArtifactPage<T>(app: ElectronApplication, title: string, code: string): Promise<T> {
  let ran: { readonly value: T } | undefined;
  await expect.poll(async () => {
    ran = await app.evaluate(async ({ webContents }, [scheme, name, script]) => {
      const page = webContents.getAllWebContents().find((contents) => !contents.isDestroyed() && contents.getURL().startsWith(scheme) && contents.getTitle() === name);
      return page ? { value: await (page.executeJavaScript(script, true) as Promise<T>) } : undefined;
    }, [ARTIFACT_SCHEME, title, code] as const);
    return ran !== undefined;
  }, { message: `the artifact page ${title} is live`, timeout: 30_000 }).toBe(true);
  return ran!.value;
}

/** A primary click in the page as main observes the user's input, which issues the view's click grant while it shows. */
export async function clickArtifactPage(app: ElectronApplication, title: string): Promise<void> {
  await app.evaluate(({ webContents }, [scheme, name]) => {
    const page = webContents.getAllWebContents().find((contents) => !contents.isDestroyed() && contents.getURL().startsWith(scheme) && contents.getTitle() === name)!;
    page.sendInputEvent({ type: 'mouseDown', x: 120, y: 240, button: 'left', clickCount: 1 });
    page.sendInputEvent({ type: 'mouseUp', x: 120, y: 240, button: 'left', clickCount: 1 });
  }, [ARTIFACT_SCHEME, title] as const);
}

/** Queues `code` (an expression) for the page's next click in `slot`. */
export const queueCall = (app: ElectronApplication, title: string, slot: string, code: string): Promise<boolean> =>
  inArtifactPage<boolean>(app, title, `window.__results[${JSON.stringify(slot)}] = null; window.__next = { slot: ${JSON.stringify(slot)}, run: () => (${code}) }; true`);

export const callOutcome = (app: ElectronApplication, title: string, slot: string): Promise<CallOutcome> =>
  inArtifactPage<CallOutcome>(app, title, `window.__results[${JSON.stringify(slot)}] ?? null`);

/** Queues `code`, clicks the page, and waits until the call started. */
export async function clickedCall(app: ElectronApplication, title: string, slot: string, code: string): Promise<void> {
  await queueCall(app, title, slot, code);
  await clickArtifactPage(app, title);
  await expect.poll(() => callOutcome(app, title, slot)).not.toBeNull();
}

/** The settled outcome of the call in `slot`. */
export async function settledCall(app: ElectronApplication, title: string, slot: string, timeout = 60_000): Promise<CallOutcome> {
  await expect.poll(() => callOutcome(app, title, slot), { timeout }).not.toBe('pending');
  return callOutcome(app, title, slot);
}

export async function send(tab: Page, text: string): Promise<void> {
  await chatInput(tab).fill(text);
  await chatInput(tab).press('Enter');
}
