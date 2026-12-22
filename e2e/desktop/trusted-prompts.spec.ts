import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { SHELL_CHANNELS } from '../../src/desktop/preload/shell-channels';
import type { DesignChatStateView } from '../../src/shared/types/design';
import { expect, test } from './support/fixtures';
import type { HermeticHome } from './support/hermetic';
import { holdSessionStates, hostMessage, openProjectChat } from './support/screenshots';
import { onMainWindow, shellPage } from './support/shell';
import { clickAnswer, promptReady } from './support/ui';
import { onPageView } from './support/windows';

// When a trusted card of the chat page takes an answer (docs/invariants.md "Theme CSS and trusted regions"): shown for its
// hold, and the whole card in view. The cards are raised with core's own messages, so no model turn is needed.

const READY = 'data-trusted-ready';
// The smallest window main allows (MIN_WINDOW_WIDTH and MIN_WINDOW_HEIGHT in main's window-layout-store.ts).
const SMALLEST = { width: 900, height: 600 };

const bash = (toolUseId: string, command: string): Record<string, unknown> => ({ type: 'requestPermission', toolUseId, toolName: 'Bash', toolInput: { command }, command, owner: { kind: 'main' } });
const elicitation = (elicitationId: string, message: string): Record<string, unknown> => ({ type: 'requestElicitation', elicitationId, serverName: 'notes', message, mode: 'url', url: 'https://example.test/' });
// core's state of a design chat, which shows the design strip above the transcript
const DESIGN = {
  designId: 'contacts-1a2b3c4d', title: 'Design · Contacts', folder: '/designs/contacts-1a2b3c4d', parentSessionId: null, parentTitle: null,
  status: 'draft', version: null, fidelity: 'interactive', ruleSet: 'full', enabled: true, superseded: false, supersededBy: null, decisions: [],
} satisfies DesignChatStateView;
const skill = (toolUseId: string): Record<string, unknown> => ({ type: 'requestSkillApproval', toolUseId, skillName: 'review-pr', owner: { kind: 'main' } });
// far more text than the window is tall
const LONG = Array.from({ length: 300 }, (_, line) => `Line ${line + 1} of what the server asks.`).join('\n');
const permissionCard = (tab: Page): Locator => tab.getByTestId('permission-card');
const yes = (tab: Page): Locator => permissionCard(tab).getByRole('option', { name: 'Yes', exact: true });

/** A project's chat whose prompts the test raises itself. */
async function promptChat(app: ElectronApplication, home: HermeticHome): Promise<Page> {
  const tab = await openProjectChat(app, home.project);
  await holdSessionStates(app, tab);
  return tab;
}

/** Every message the chat page posts to main from now on, as JSON text. */
async function recordPosts(app: ElectronApplication, tab: Page): Promise<() => Promise<string[]>> {
  await app.evaluate(({ webContents }, url) => {
    const target = webContents.getAllWebContents().find((contents) => contents.getURL() === url);
    if (!target) throw new Error(`no chat page at ${url}`);
    const seen: string[] = [];
    (globalThis as { __e2ePosts?: string[] }).__e2ePosts = seen;
    target.ipc.on('damocles:panel:post', (_event, payload: unknown) => seen.push(typeof payload === 'string' ? payload : JSON.stringify(payload)));
  }, tab.url());
  return () => app.evaluate(() => [...((globalThis as { __e2ePosts?: string[] }).__e2ePosts ?? [])]);
}

/** Where a card is drawn in the chat page, and how far the page and the document are scrolled. */
const placed = (card: Locator): Promise<{ scrollTop: number; whole: boolean; margin: number; documentScroll: number }> => card.evaluate((element) => {
  const scroller = document.querySelector('[data-testid="chat-page"]')!;
  const view = scroller.getBoundingClientRect();
  const rect = element.getBoundingClientRect();
  return {
    scrollTop: scroller.scrollTop,
    whole: rect.top >= view.top && rect.bottom <= view.bottom,
    margin: parseFloat(getComputedStyle(element).scrollMarginBottom),
    documentScroll: document.scrollingElement!.scrollTop,
  };
});
const scrollPage = (tab: Page, top: number): Promise<void> => tab.getByTestId('chat-page').evaluate((scroller, to) => {
  scroller.scrollTop = to;
}, top);

const answered = async (posts: () => Promise<string[]>, id: string): Promise<boolean> => (await posts()).some((post) => post.includes(id));

/** Records every value the ready state of a card takes from now on, with the time of each. */
async function recordReady(tab: Page): Promise<() => Promise<Array<{ readonly card: string; readonly ready: string; readonly at: number }>>> {
  await tab.evaluate((attribute) => {
    const log: Array<{ card: string; ready: string; at: number }> = [];
    (window as { __e2eReady?: typeof log }).__e2eReady = log;
    new MutationObserver((records) => {
      for (const record of records) {
        const element = record.target as HTMLElement;
        const ready = element.getAttribute(attribute);
        if (ready !== null) log.push({ card: element.dataset.testid ?? '', ready, at: performance.now() });
      }
    }).observe(document.body, { attributes: true, attributeFilter: [attribute], subtree: true });
  }, READY);
  return () => tab.evaluate(() => [...((window as { __e2eReady?: Array<{ card: string; ready: string; at: number }> }).__e2eReady ?? [])]);
}

/** Keeps, in main, the chat slot rectangle the shell last reported; the shell reports only a change. */
async function recordSlotReports(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ ipcMain }, channel) => {
    ipcMain.on(channel, (_event, bounds: unknown) => {
      (globalThis as { __e2eSlot?: unknown }).__e2eSlot = bounds;
    });
  }, SHELL_CHANNELS.contentBounds);
}

/**
 * Zooms the chat page and waits until it lays out at `zoom` for good. Chromium zooms every page of the origin, the shell too,
 * whose grid tracks then glide and resize the chat view frame by frame, changing the dock's height and the page's scroll range.
 */
async function zoomTo(app: ElectronApplication, tab: Page, zoom: number): Promise<void> {
  const shell = await shellPage(app);
  await app.evaluate(({ webContents }, [url, factor]) => {
    webContents.getAllWebContents().find((contents) => contents.getURL() === url)!.setZoomFactor(factor as number);
  }, [tab.url(), zoom] as const);
  await expect.poll(async () => {
    const grid = await shell.evaluate(() => {
      const root = document.querySelector<HTMLElement>('[data-testid="layout-grid"]')!;
      // a style read starts the track transition a zoom that just arrived causes
      void getComputedStyle(root).gridTemplateColumns;
      const slot = document.querySelector('[data-testid="chat-slot"]')!.getBoundingClientRect();
      const [x, y] = [Math.round(slot.left), Math.round(slot.top)];
      return { ratio: devicePixelRatio, gliding: root.getAnimations().length > 0, slot: { x, y, width: Math.round(slot.right) - x, height: Math.round(slot.bottom) - y } };
    });
    const main = await onPageView(app, tab.url(), ({ electron: { screen }, window, view }, url) => {
      if (!view) throw new Error(`no view for ${url}`);
      return { view: view.getBounds(), scale: screen.getDisplayMatching(window.getBounds()).scaleFactor, reported: (globalThis as { __e2eSlot?: unknown }).__e2eSlot };
    }, tab.url());
    const page = await tab.evaluate(() => ({ ratio: devicePixelRatio, width: visualViewport!.width, height: visualViewport!.height }));
    const at = (ratio: number): boolean => Math.abs(ratio / main.scale - zoom) < 0.001;
    const reported = main.reported as Partial<typeof grid.slot> | undefined;
    return {
      zoomed: at(grid.ratio) && at(page.ratio),
      glided: !grid.gliding,
      // main places the chat view on the shell's last report
      reported: (['x', 'y', 'width', 'height'] as const).every((key) => reported?.[key] === grid.slot[key]),
      filled: Math.abs(page.width * page.ratio - main.view.width * main.scale) < 1 && Math.abs(page.height * page.ratio - main.view.height * main.scale) < 1,
    };
  }, { message: `zoom ${zoom} settles` }).toEqual({ zoomed: true, glided: true, reported: true, filled: true });
}

/** Sizes the window to the smallest main allows, and waits until the chat page lays out at it. */
async function toSmallestWindow(app: ElectronApplication, tab: Page): Promise<void> {
  await onMainWindow(app, ({ window }, size) => {
    if (window.isMaximized()) window.unmaximize();
    window.setSize(size.width, size.height);
  }, SMALLEST);
  await expect.poll(() => tab.evaluate(() => innerHeight)).toBeLessThan(SMALLEST.height);
}

test('a request just shown is held for half a second, and so is the request that replaces an answered one', async ({ home, launch }) => {
  test.setTimeout(120_000);
  const { app } = await launch();
  const tab = await promptChat(app, home);
  const posts = await recordPosts(app, tab);
  const readyLog = await recordReady(tab);

  await hostMessage(app, tab, bash('e2e-hold-1', 'echo one'));
  await hostMessage(app, tab, bash('e2e-hold-2', 'echo two'));
  await expect(permissionCard(tab)).toContainText('echo one');
  await promptReady(permissionCard(tab));
  // the card said it was held before it said it was ready, for at least the hold
  const first = (await readyLog()).filter((entry) => entry.card === 'permission-card');
  expect(first[0]!.ready).toBe('false');
  expect(first.at(-1)!.ready).toBe('true');
  expect(first.find((entry) => entry.ready === 'true')!.at - first[0]!.at).toBeGreaterThanOrEqual(450);

  // A double-click on Yes, 150 ms apart, in the page's own time: the second click lands on whatever the page shows by then.
  const second = await tab.evaluate(async () => {
    const option = (): HTMLElement | null => document.querySelector('[data-testid="permission-card"] [data-testid="permission-option-yes"]');
    option()!.click();
    await new Promise((resolve) => setTimeout(resolve, 150));
    option()?.click();
    return document.querySelector('[data-testid="permission-card"]')?.getAttribute('data-trusted-ready') ?? null;
  });
  await expect.poll(() => answered(posts, 'e2e-hold-1')).toBe(true);
  await expect(permissionCard(tab)).toContainText('echo two');
  // the second click reached no card that takes an answer: the first was leaving or gone, the next one held
  expect(second === null || second === 'false').toBe(true);
  await promptReady(permissionCard(tab));
  expect(await answered(posts, 'e2e-hold-2')).toBe(false);

  await yes(tab).click();
  await expect.poll(() => answered(posts, 'e2e-hold-2')).toBe(true);
  await expect(permissionCard(tab)).toHaveCount(0);
});

test('a dock card answers only while the whole of it is in view, at every zoom, and a tall one fits the smallest window', async ({ home, launch }) => {
  test.setTimeout(180_000);
  const { app } = await launch();
  const tab = await promptChat(app, home);
  // before the window shrinks, so the slot report its resize causes is kept
  await recordSlotReports(app);
  await toSmallestWindow(app, tab);
  const posts = await recordPosts(app, tab);

  await hostMessage(app, tab, elicitation('e2e-tall', LONG));
  await hostMessage(app, tab, bash('e2e-next', 'echo next'));
  const tall = tab.getByTestId('elicitation-card');
  // the bar is in the dock before anything is measured: one that mounts later moves the card under it
  await expect(tab.getByTestId('prompt-queue')).toContainText('1 of 2');
  await promptReady(tall);

  const geometry = (): Promise<{ card: number; inner: number; scrolls: boolean }> => tall.evaluate((card) => {
    const scroller = document.querySelector('[data-testid="chat-page"]')!;
    return { card: card.getBoundingClientRect().height, inner: innerHeight, scrolls: scroller.scrollHeight > scroller.clientHeight + 1 };
  });
  const decline = tall.getByRole('button', { name: 'Decline', exact: true });

  for (const zoom of [1, 0.9, 1.1]) {
    await zoomTo(app, tab, zoom);
    // one bounded card: 70% of the page however long its text is, on a page that scrolls
    await expect.poll(async () => {
      const measured = await geometry();
      return measured.scrolls && measured.card <= measured.inner * 0.7 + 1 && measured.card > measured.inner * 0.5;
    }, { message: `zoom ${zoom}` }).toBe(true);

    // brought whole into view, it takes an answer
    await tall.evaluate((card) => card.scrollIntoView({ block: 'nearest' }));
    await promptReady(tall);
    await expect(decline).not.toHaveAttribute('aria-disabled', 'true');

    // scrolled back to the top of the page, with its bottom past the fold, it is held, and says so on its controls
    await scrollPage(tab, 0);
    expect((await placed(tall)).whole, `zoom ${zoom}`).toBe(false);
    await expect(tall, `zoom ${zoom}`).toHaveAttribute(READY, 'false');
    await expect(decline).toHaveAttribute('aria-disabled', 'true');
    await decline.dispatchEvent('click');
    expect(await answered(posts, 'e2e-tall'), `zoom ${zoom}`).toBe(false);
  }

  await zoomTo(app, tab, 1);
  await tall.evaluate((card) => card.scrollIntoView({ block: 'nearest' }));
  await promptReady(tall);
  await decline.click();
  await expect.poll(() => answered(posts, 'e2e-tall')).toBe(true);

  // the prompt that waited behind it takes its place, whole in view with no scroll of the user's, and answers
  await promptReady(permissionCard(tab));
  expect((await placed(permissionCard(tab))).whole).toBe(true);
  await yes(tab).click();
  await expect.poll(() => answered(posts, 'e2e-next')).toBe(true);
});

test('a card shown below the fold is brought whole into view with no scroll of the user\'s, and again when a row above the transcript or the bar over it pushes it down', async ({ home, launch }) => {
  test.setTimeout(120_000);
  const { app } = await launch();
  const tab = await promptChat(app, home);
  await toSmallestWindow(app, tab);

  // taller than what the page has left under the transcript's quarter, so at scroll 0 it mounts partly past the fold
  await hostMessage(app, tab, elicitation('e2e-low-1', LONG));
  const low = tab.getByTestId('elicitation-card');
  await promptReady(low);
  const first = await placed(low);
  // the page scrolled, the document did not, and the card stops clear of the edge by more than its 10px entrance slide
  expect(first).toEqual({ scrollTop: expect.any(Number), whole: true, margin: expect.any(Number), documentScroll: 0 });
  expect(first.scrollTop).toBeGreaterThan(0);
  expect(first.margin).toBeGreaterThanOrEqual(10);

  // Scrolled back up by the user, to the top or short of it, it is cut off at the fold and held, and stays so. The design strip
  // then mounts above the transcript, which holds its least height, and pushes the dock down with nothing in it resized.
  for (const [scrolledTo, design] of [[0, DESIGN], [6, null], [6, DESIGN]] as const) {
    await scrollPage(tab, scrolledTo);
    await expect(low).toHaveAttribute(READY, 'false');
    expect(await placed(low)).toMatchObject({ scrollTop: scrolledTo, whole: false });
    await hostMessage(app, tab, { type: 'designState', design, link: null });
    await expect(tab.getByTestId('design-header')).toHaveCount(design ? 1 : 0);
    // the strip's leave pulls the card up by more than the user scrolled, so it too ends whole
    await expect.poll(async () => (await placed(low)).whole).toBe(true);
    await promptReady(low);
    expect((await placed(low)).documentScroll).toBe(0);
  }

  // the bar over the card pushes it down past the fold too, and comes into view with it
  const pushed = await placed(low);
  await hostMessage(app, tab, skill('e2e-low-2'));
  const bar = tab.getByTestId('prompt-queue');
  await expect(bar).toBeVisible();
  await expect.poll(async () => (await placed(low)).whole).toBe(true);
  await promptReady(low);
  expect((await placed(low)).scrollTop).toBeGreaterThan(pushed.scrollTop);
  expect((await placed(bar)).whole).toBe(true);

  // the screenshot grant strip docks under the card, on a page with no room for both, and is not revealed at the card's cost
  await hostMessage(app, tab, { type: 'themeScreenshotGrant', granted: true });
  const strip = tab.getByTestId('theme-screenshot-grant');
  await expect(strip).toHaveAttribute(READY, 'false');
  await promptReady(low);
  expect((await placed(low)).whole).toBe(true);
  expect((await placed(strip)).whole).toBe(false);
});

test('a tall card leaves the transcript a quarter of the page, in which a long transcript still scrolls, until it has left', async ({ home, launch }) => {
  test.setTimeout(120_000);
  const { app } = await launch();
  const tab = await promptChat(app, home);
  await toSmallestWindow(app, tab);
  for (let line = 0; line < 40; line++) {
    await hostMessage(app, tab, { type: 'userMessage', content: `Message ${line} of a long transcript.`, correlationId: `e2e-long-${line}`, promptIndex: line });
  }
  await expect(tab.getByText('Message 39 of a long transcript.', { exact: true })).toBeVisible();
  const frame = tab.getByTestId('transcript-frame');
  const measured = (): Promise<{ share: number; scrolls: boolean; moves: boolean }> => frame.evaluate((element) => {
    const view = element.querySelector('.message-container')!;
    const was = view.scrollTop;
    view.scrollTop = 0;
    const moves = was > 0 && view.scrollTop === 0;
    view.scrollTop = was;
    return { share: element.getBoundingClientRect().height / innerHeight, scrolls: view.clientHeight < view.scrollHeight, moves };
  });

  await hostMessage(app, tab, elicitation('e2e-floor', LONG));
  const card = tab.getByTestId('elicitation-card');
  await promptReady(card);
  const docked = await measured();
  expect(docked.share).toBeGreaterThanOrEqual(0.2499);
  expect(docked).toMatchObject({ scrolls: true, moves: true });
  expect((await placed(frame)).documentScroll).toBe(0);

  // no frame of the answered card's leave squeezes the transcript
  const least = frame.evaluate((element) => new Promise<number>((resolve) => {
    let low = Infinity;
    const sample = (): void => {
      low = Math.min(low, element.getBoundingClientRect().height / innerHeight);
      if (document.querySelector('[data-dock-prompt]')) requestAnimationFrame(sample);
      else resolve(low);
    };
    sample();
  }));
  await card.getByRole('button', { name: 'Decline', exact: true }).click();
  expect(await least).toBeGreaterThanOrEqual(0.2499);
});

test('waiting prompts show one at a time under a bar that walks through them, and none loses what was typed in it', async ({ home, launch }) => {
  test.setTimeout(120_000);
  const { app } = await launch();
  const tab = await promptChat(app, home);
  const posts = await recordPosts(app, tab);
  // every frame from here on: how many prompt cards the page draws
  await tab.evaluate(() => {
    const seen = { most: 0 };
    (window as { __e2eCards?: typeof seen }).__e2eCards = seen;
    const frame = (): void => {
      seen.most = Math.max(seen.most, document.querySelectorAll('[data-dock-prompt]').length);
      requestAnimationFrame(frame);
    };
    frame();
  });
  await tab.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

  await hostMessage(app, tab, bash('e2e-queue-1', 'echo one'));
  const bar = tab.getByRole('group', { name: 'Waiting prompts', exact: true });
  await promptReady(permissionCard(tab));
  await expect(bar).toHaveCount(0);
  await hostMessage(app, tab, elicitation('e2e-queue-2', 'Open the page.'));
  await hostMessage(app, tab, bash('e2e-queue-3', 'echo three'));
  await expect(bar).toContainText('1 of 3');
  await expect(permissionCard(tab)).toContainText('echo one');
  await permissionCard(tab).getByTestId('permission-feedback').fill('use a branch');

  // walked from the keyboard, with focus left on the button though each card's options would take it as they mount
  const next = bar.getByRole('button', { name: 'Next prompt', exact: true });
  await next.focus();
  await tab.keyboard.press('Enter');
  await expect(tab.getByTestId('elicitation-card')).toBeVisible();
  await expect(next).toBeFocused();
  await tab.keyboard.press('Enter');
  await expect(permissionCard(tab)).toContainText('echo three');
  await expect(tab.getByTestId('prompt-queue-status')).toHaveText('Prompt 3 of 3');
  await promptReady(permissionCard(tab));
  await expect(next).toBeFocused();
  await tab.keyboard.press('Enter');
  await expect(bar).toContainText('1 of 3');
  await expect(permissionCard(tab).getByTestId('permission-feedback')).toHaveValue('use a branch');
  await bar.getByRole('button', { name: 'Previous prompt', exact: true }).click();
  await expect(permissionCard(tab)).toContainText('echo three');

  // a digit answers the shown prompt alone, and the last one's place falls to the one before it
  await promptReady(permissionCard(tab));
  await tab.keyboard.press('2');
  await expect.poll(() => answered(posts, 'e2e-queue-3')).toBe(true);
  await expect(tab.getByTestId('elicitation-card')).toBeVisible();
  await expect(bar).toContainText('2 of 2');

  // a notification's Review shows the prompt it is about
  await hostMessage(app, tab, { type: 'focusAttention', kind: 'approval' });
  await expect(permissionCard(tab)).toContainText('echo one');
  await expect(permissionCard(tab).getByRole('option', { name: 'Yes', exact: true })).toBeFocused();
  await promptReady(permissionCard(tab));
  await yes(tab).click();
  await expect(bar).toHaveCount(0);
  await clickAnswer(tab.getByTestId('elicitation-card').getByRole('button', { name: 'Decline', exact: true }));
  await expect(tab.getByTestId('elicitation-card')).toHaveCount(0);
  expect(await answered(posts, 'e2e-queue-1')).toBe(true);
  expect(await answered(posts, 'e2e-queue-2')).toBe(true);
  expect(await tab.evaluate(() => (window as { __e2eCards?: { most: number } }).__e2eCards!.most)).toBe(1);
});

test('the attention ring never holds the card it plays on', async ({ home, launch }) => {
  test.setTimeout(120_000);
  const { app } = await launch();
  const tab = await promptChat(app, home);
  await hostMessage(app, tab, bash('e2e-attention', 'echo look'));
  await promptReady(permissionCard(tab));

  // every frame of the animation and of the visibility check's next reports after it
  const sampled = tab.evaluate(() => new Promise<{ played: boolean; states: string[] }>((resolve) => {
    const card = document.querySelector<HTMLElement>('[data-testid="permission-card"]')!;
    const states = new Set<string>();
    let played = false;
    let ended: number | undefined;
    const frame = (): void => {
      states.add(card.getAttribute('data-trusted-ready') ?? 'none');
      const playing = card.classList.contains('d-attention');
      played ||= playing;
      if (played && !playing) ended ??= performance.now();
      if (ended !== undefined && performance.now() - ended > 400) resolve({ played, states: [...states] });
      else requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }));
  await hostMessage(app, tab, { type: 'focusAttention', kind: 'approval' });
  expect(await sampled).toEqual({ played: true, states: ['true'] });
});
