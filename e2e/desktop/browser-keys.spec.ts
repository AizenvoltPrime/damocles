import type { Page } from '@playwright/test';
import { activeChat, expect, test } from './support/fixtures';
import { seedStubModel, writeUserSettings } from './support/hermetic';
import { startOpenAIStub } from './support/openai-stub';
import { browserTabs, chromeEnv, clickPageCanvas, openPage, pageFramesShown, pageViewOf, startSite, systemChrome } from './support/browser';
import { pressKeys, PRIMARY } from './support/shell';
import { chatInput } from './support/ui';

// Each key also repaints the page, so every press yields a fresh screencast frame.
const KEYS_PAGE = `<!doctype html><title>keys</title>
<body style="margin:0;font:24px sans-serif"><p id="log">-</p>
<script>
const seen = [];
document.addEventListener('keydown', (e) => {
  if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
  seen.push((e.ctrlKey ? 'Ctrl+' : '') + (e.metaKey ? 'Cmd+' : '') + (e.altKey ? 'Alt+' : '') + (e.shiftKey ? 'Shift+' : '') + e.key.toUpperCase());
  document.title = seen.join(' ');
  document.getElementById('log').textContent = document.title;
});
</script>`;

type FrameLog = { frames: string[] };

/** Starts recording the size of every screencast frame the page view receives from core. */
async function recordFrames(view: Page): Promise<void> {
  await view.evaluate(() => {
    const log: FrameLog = { frames: [] };
    (window as unknown as { frameLog: FrameLog }).frameLog = log;
    (window as unknown as { damoclesBridge: { onMessage(listener: (message: { type?: string; width?: number; height?: number }) => void): void } }).damoclesBridge.onMessage((message) => {
      if (message.type === 'frame') log.frames.push(`${message.width}x${message.height}`);
    });
  });
}

const takeFrames = (view: Page): Promise<string[]> => view.evaluate(() => {
  const log = (window as unknown as { frameLog: FrameLog }).frameLog;
  const frames = log.frames;
  log.frames = [];
  return frames;
});

test("Chrome's DevTools and history keys reach the page without leaving it or shrinking it, and Ctrl+W closes the page's tab", async ({ clipboard: _clipboard, home, launch }) => {
  const chrome = systemChrome();
  test.skip(chrome === undefined, 'No system-wide Chrome or Edge is installed on this runner, and the browser feature launches the installed browser by channel.');
  test.setTimeout(180_000);
  const stub = await startOpenAIStub();
  const site = await startSite(() => 'unused', {
    '/keys': (res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(KEYS_PAGE);
    },
  });
  try {
    seedStubModel(home, stub.baseUrl);
    writeUserSettings(home, { 'damocles.browser.enabled': true });
    const { app } = await launch({ env: chromeEnv() });
    const chat = await activeChat(app);
    await expect(chatInput(chat)).toBeVisible();
    const url = `${site.url}/keys`;
    await openPage(app, chat, url);
    await pageFramesShown(app);
    const [page] = await browserTabs(app);
    const urlPart = `/panel/${page!.id}/`;
    const title = async (): Promise<string> => (await browserTabs(app))[0]!.title;
    const view = await pageViewOf(app, page!.id);
    await recordFrames(view);

    await clickPageCanvas(app, urlPart, 0.5, 0.5);
    await pressKeys(app, urlPart, 'A');
    await expect.poll(title).toBe('A');
    let baseline: string[] = [];
    await expect.poll(async () => (baseline = [...baseline, ...await takeFrames(view)]).length).toBeGreaterThan(0);
    const fullSize = baseline.at(-1)!;

    if (process.platform !== 'darwin') {
      await pressKeys(app, urlPart, 'I', ['control', 'shift']);
      await pressKeys(app, urlPart, 'C', ['control', 'shift']);
      await pressKeys(app, urlPart, 'F12');
      await pressKeys(app, urlPart, 'H', ['control']);
      await expect.poll(title).toBe('A Ctrl+Shift+I Ctrl+Shift+C F12 Ctrl+H');
      // DevTools docks in Chrome's window, and history navigates, a moment after the key; the settle lets either show.
      await new Promise((resolve) => setTimeout(resolve, 1000));
      expect(await title()).toBe('A Ctrl+Shift+I Ctrl+Shift+C F12 Ctrl+H');
      const tabs = await browserTabs(app);
      expect(tabs.map((tab) => [tab.id, tab.browser.url])).toEqual([[page!.id, url]]);

      // The frame size is what the canvas letterboxes: DevTools docked in Chrome's window shrinks it, while the page view's own size does not change.
      await takeFrames(view);
      await pressKeys(app, urlPart, 'B');
      await expect.poll(title).toBe('A Ctrl+Shift+I Ctrl+Shift+C F12 Ctrl+H B');
      let after: string[] = [];
      await expect.poll(async () => (after = [...after, ...await takeFrames(view)]).length).toBeGreaterThan(0);
      expect(after.at(-1)).toBe(fullSize);
    }

    await clickPageCanvas(app, urlPart, 0.5, 0.5);
    await pressKeys(app, urlPart, 'W', [PRIMARY]);
    await expect.poll(async () => (await browserTabs(app)).length).toBe(0);
    await expect(chatInput(chat)).toBeVisible();
  } finally {
    await site.close();
    await stub.close();
  }
});
