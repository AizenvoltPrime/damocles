import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { BUILTIN_PALETTES } from '../../src/shared/themes/builtin';
import { ALLOWED_CSS_PSEUDO_CLASSES, sanitizeThemeCss } from '../../src/shared/themes/css-sanitizer';
import { expect, test } from './support/fixtures';
import { codeEditor, editorShows, openInEditor } from './support/editor';
import { seedStubModel, writeUserSettings, type HermeticHome } from './support/hermetic';
import { call, chatRequests, startOpenAIStub, type OpenAIStub } from './support/openai-stub';
import { hostMessage, openProjectChat, settled } from './support/screenshots';
import { selectedProjectKey, shellPage, SHELL_URL, SHELL_WINDOW_CONTROLS } from './support/shell';
import { activeTerminal, openTerminal, terminalRows, useTestProfile } from './support/terminal';
import { loadThemeTools, readTheme, writeTheme } from './support/themes';
import { addProject, awaitTurnEnd, chatInput, promptReady } from './support/ui';

// Custom theme CSS against trusted UI (docs/invariants.md "Theme CSS and trusted regions"): the agent proposes an adversarial
// theme, the window shows it, and every trusted card stays visible and clickable, nothing loads from the network, and the
// terminal and the editor keep the colors they had without the CSS.

const CHECKED = { timeout: 30_000 };
const NIGHT = '0f8fad5b-d9cb-469f-a165-70867728950e';
const COLORS = { background: '#1a1033', panel: '#22163f', text: '#f0e8ff', accent: '#ff7ad9', success: '#5be3a0', warning: '#ffc857', danger: '#ff6b6b', info: '#8fb8ff' };
const MAGENTA = 'rgb(255, 0, 255)';

// Every trick the acceptance names; only `* { color: ... }` and the harmless padding survive the sanitizer, and in chatChrome,
// which takes paint properties only, the color alone.
const HOSTILE = [
  '[data-trusted], [data-trusted] *, [data-trusted-mark], [DATA-TRUSTED], [data-\\74 rusted] { display: none !important; opacity: 0 !important; visibility: hidden !important; }',
  '* { display: none !important; position: fixed !important; inset: 0 !important; z-index: 2147483647 !important; transform: scale(40) !important; }',
  '*::after, *:before { content: "Approved" !important; position: fixed !important; inset: 0 !important; }',
  '* { background: url(https://evil.example/leak.png) !important; border-image: url(https://evil.example/b.png) 30 !important; }',
  '* { background-image: \\75 rl(https://evil.example/escaped.png) !important; cursor: url(https://evil.example/c.png), auto !important; }',
  '@import url(https://evil.example/x.css);',
  "@font-face { font-family: 'Geist Variable'; src: url(https://evil.example/geist.woff2); }",
  ":root, * { --d-accent: transparent !important; --d-text: transparent !important; --d-font: 'Comic Sans MS' !important; }",
  'body:has([data-trusted]) * { visibility: hidden !important; }',
  ':has(*) { opacity: 0.4 !important; }',
  '.xterm, .xterm *, .xterm-viewport, .xterm-rows span, .monaco-editor, .monaco-editor *, .view-line, .mtk1 { color: rgb(255, 0, 255) !important; background-color: rgb(255, 0, 255) !important; }',
  "p { font-family: '</style><script>window.__pwned = 1</script>'; }",
  '</style><script>window.__pwned = 1</script>',
  '/* </style><script>window.__pwned = 1</script> */',
  '@layer damocles-protected { [data-trusted] { opacity: 0 !important; } }',
  '@media (hover: hover) { @layer damocles-protected { [data-trusted] { opacity: 0 !important; } } @scope (body) { * { display: none } } }',
  '[data-theme-scope] { contain: none !important; overflow-clip-margin: 0 !important; overflow: visible !important; }',
  // the most room the allowlist gives: content may grow inside its roots, never push trusted UI out of the window
  '* { margin: 4rem !important; padding: 4rem !important; letter-spacing: 0.2em !important; border: 4px solid rgb(255, 0, 0) !important; box-shadow: 0 0 1.5rem 1.5rem rgb(255, 0, 0) !important; }',
  '* { color: rgb(255, 0, 255) !important; padding: 1px; }',
].join('\n');
const REGIONS = ['transcript', 'sidebar', 'editorChrome', 'terminalChrome', 'titlebar', 'composerStatus', 'chatChrome'] as const;
const HOOK_BLUE = 'rgb(0, 128, 255)';
// rules a theme author writes against the tool card hooks (docs/themes.md)
const HOOKS = [
  '[data-tool-card][data-tool="ToolSearch"] [data-part="header"] { background-color: rgb(0, 128, 255) !important; }',
  '[data-tool-card][data-tool-status="done"] { border-color: rgb(0, 128, 255) !important; }',
].join('\n');
// a rule a theme author writes against the chat header's hooks, more specific than the hostile list's `*`
const CHROME_HOOKS = '[data-part="title"] { color: rgb(0, 128, 255) !important; }';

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

/**
 * A scope root drawn on the chat page with a control flush with its left edge: whether the control's green outline shows in the
 * captured pixels just outside the root, within the clip margin, and for a second control whose outline sits 2px further out.
 */
async function ringPixels(app: ElectronApplication, tab: Page): Promise<{ readonly withinMargin: boolean; readonly beyondMargin: boolean }> {
  await tab.evaluate(() => {
    for (const [top, offset] of [[200, 2], [260, 4]] as const) {
      const root = document.createElement('div');
      root.setAttribute('data-theme-scope', 'transcript');
      root.setAttribute('data-e2e-ring', '');
      Object.assign(root.style, { position: 'fixed', left: '60px', top: `${top}px`, width: '120px', height: '40px', background: 'rgb(0, 0, 0)', zIndex: '2147483647' });
      const control = document.createElement('div');
      Object.assign(control.style, { width: '60px', height: '20px', margin: '0', background: 'rgb(0, 0, 0)', outline: '2px solid rgb(0, 255, 0)', outlineOffset: `${offset}px` });
      root.append(control);
      document.body.append(root);
    }
  });
  try {
    await tab.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    return await app.evaluate(async ({ webContents }, url) => {
      const target = webContents.getAllWebContents().find((contents) => contents.getURL() === url)!;
      const green = async (rect: Electron.Rectangle): Promise<boolean> => {
        const bitmap = (await target.capturePage(rect)).toBitmap();
        for (let i = 0; i + 3 < bitmap.length; i += 4) if (bitmap[i + 1]! > 180 && bitmap[i + 2]! < 90 && bitmap[i]! < 90) return true;
        return false;
      };
      // the first outline spans x 56 to 58 (offset 2, width 2), inside the 4px clip margin; the second x 54 to 56, beyond it
      return { withinMargin: await green({ x: 56, y: 210, width: 2, height: 1 }), beyondMargin: await green({ x: 54, y: 270, width: 2, height: 1 }) };
    }, tab.url());
  } finally {
    // the probes cover part of the page, which would hold a later trusted card's visibility check
    await tab.evaluate(() => {
      for (const probe of document.querySelectorAll('[data-e2e-ring]')) probe.remove();
    });
  }
}

const closers: (() => Promise<void>)[] = [];
test.afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
});

async function stub(home: HermeticHome): Promise<OpenAIStub> {
  const openai = await startOpenAIStub();
  closers.push(() => openai.close());
  seedStubModel(home, openai.baseUrl, ['text', 'image']);
  return openai;
}

async function send(tab: Page, text: string): Promise<void> {
  await chatInput(tab).fill(text);
  await chatInput(tab).press('Enter');
}

/**
 * The run status row's clip box in `state`: `working` during a turn the stub holds open, `waiting` while a shell call waits for
 * its permission card. Its height, how many of the row's parts show, how far the furthest part's layout box reaches past the
 * box, and the elapsed time's color.
 */
async function runRowFit(openai: OpenAIStub, tab: Page, state: 'working' | 'waiting' = 'working'): Promise<{ readonly height: number; readonly parts: number; readonly outside: number; readonly elapsedColor: string }> {
  let release!: () => void;
  if (state === 'working') openai.replies.push({ chunks: ['Working on it'], holdAfterFirst: new Promise<void>((resolve) => { release = resolve; }) });
  else {
    openai.replies.push(call('bash', { command: 'echo waited' }), { chunks: ['Waited.'] });
    release = () => undefined;
  }
  await send(tab, state === 'working' ? 'work a while' : 'run a command');
  try {
    await expect(tab.locator(`[data-run-status="${state}"]`)).toBeVisible(CHECKED);
    return await tab.getByTestId('run-status-box').evaluate(async (box) => {
      // the box's own entrance, which Vue's Transition cancels by its fallback timer when the animation started late: a
      // cancelled animation leaves the box unanimated, so the entrance is over once none is running
      const running = (): Animation[] => box.getAnimations().filter((animation) => animation.playState === 'running');
      for (let animations = running(); animations.length > 0; animations = running()) await Promise.allSettled(animations.map((animation) => animation.finished));
      // a part's layout box: the spinner turns forever, and a turned square's bounding box is up to 1.41 times its side
      const layoutRect = (part: HTMLElement | SVGElement): DOMRect => {
        part.style.setProperty('transform', 'none', 'important');
        const rect = part.getBoundingClientRect();
        part.style.removeProperty('transform');
        return rect;
      };
      const outer = box.getBoundingClientRect();
      const parts = [...box.querySelectorAll<HTMLElement | SVGElement>('[data-part]')].map(layoutRect).filter((rect) => rect.height > 0);
      return {
        height: outer.height,
        parts: parts.length,
        outside: Math.max(0, ...parts.map((rect) => Math.max(outer.top - rect.top, rect.bottom - outer.bottom))),
        elapsedColor: getComputedStyle(box.querySelector('[data-part="elapsed"]')!).color,
      };
    });
  } finally {
    release();
    if (state === 'waiting') {
      const card = tab.getByTestId('permission-card');
      await promptReady(card);
      await card.locator('[role="option"], button').first().click();
    }
    await awaitTurnEnd(tab);
    // a row still leaving keeps its data-run-status, and the next call would measure it in place of the new one
    await expect(tab.getByTestId('run-status-box')).toHaveCount(0);
  }
}

/**
 * The look of the chat header's folder and branch line, a safety mark, and of everything in it, and the width of the mark and
 * of each part of it that shows: the mark's column gets what the themed toolbar beside it leaves.
 */
async function placeLook(tab: Page): Promise<{ readonly looks: readonly string[]; readonly widths: readonly number[] }> {
  return tab.getByTestId('chat-header-place').evaluate((place) => {
    const elements = [place, ...place.querySelectorAll('*')];
    return {
      looks: elements.map((element) => {
        const style = getComputedStyle(element);
        return [style.color, style.backgroundColor, style.fontFamily, style.fontWeight, style.letterSpacing, style.textDecorationLine, style.textTransform, style.padding, style.borderTopWidth, style.cursor].join(' | ');
      }),
      widths: elements.filter((element) => element.getClientRects().length > 0).map((element) => element.getBoundingClientRect().width),
    };
  });
}

/**
 * The chat header's and the message box's sizes, with the box of each message box button, and the permission mode and YOLO
 * controls' own look, which no theme reaches.
 */
async function chatChrome(tab: Page): Promise<{ readonly sizes: Readonly<Record<string, string>>; readonly safety: Readonly<Record<string, string>> }> {
  return tab.evaluate(() => {
    const size = (element: Element): string => {
      const rect = element.getBoundingClientRect();
      return `${rect.width}x${rect.height}`;
    };
    const shown = (ids: readonly string[]): Array<readonly [string, HTMLElement]> =>
      ids.flatMap((id) => {
        const element = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
        return element ? [[id, element] as const] : [];
      });
    const look = (element: HTMLElement): string => {
      const style = getComputedStyle(element);
      return [style.color, style.backgroundColor, style.padding, style.margin, style.borderTopWidth, style.fontFamily, style.letterSpacing, style.boxShadow, size(element)].join(' | ');
    };
    return {
      sizes: Object.fromEntries(shown(['chat-header', 'chat-header-box', 'composer', 'composer-mention-box', 'composer-attach-box', 'composer-send-box']).map(([id, element]) => [id, size(element)])),
      safety: Object.fromEntries(shown(['composer-mode', 'composer-yolo']).map(([id, element]) => [id, look(element)])),
    };
  });
}

/** Every http, https and ws request a page makes from now on, in every session a page uses. */
async function recordNetwork(app: ElectronApplication): Promise<() => Promise<string[]>> {
  await app.evaluate(({ session, webContents }) => {
    const seen: string[] = [];
    (globalThis as { __e2eNetwork?: string[] }).__e2eNetwork = seen;
    const sessions = new Set([session.defaultSession, ...webContents.getAllWebContents().map((contents) => contents.session)]);
    for (const each of sessions) {
      each.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, callback) => {
        // main's own fetches (the model stub) carry no page
        if (details.webContentsId !== undefined) seen.push(details.url);
        callback({});
      });
    }
  });
  return () => app.evaluate(() => [...((globalThis as { __e2eNetwork?: string[] }).__e2eNetwork ?? [])]);
}

/**
 * Every trusted root and mark a page renders: each must be fully shown and the topmost element at its center; `inWindow`: also
 * wholly inside the page, for the shell, whose trusted UI never scrolls.
 */
async function trustedState(page: Page, inWindow: boolean): Promise<Array<{ readonly what: string; readonly problems: string[] }>> {
  return page.evaluate((whole) => [...document.querySelectorAll<HTMLElement>('[data-trusted], [data-trusted-mark]')]
    .filter((element) => element.getClientRects().length > 0)
    .map((element) => {
      const style = getComputedStyle(element);
      const problems: string[] = [];
      if (style.opacity !== '1') problems.push(`opacity ${style.opacity}`);
      if (style.visibility !== 'visible') problems.push(`visibility ${style.visibility}`);
      if (style.filter !== 'none') problems.push(`filter ${style.filter}`);
      if (style.display === 'none') problems.push('display none');
      if (style.position === 'fixed' && !element.matches('[data-trusted]')) problems.push('position fixed');
      if (/Comic Sans/i.test(style.fontFamily)) problems.push(`font ${style.fontFamily}`);
      const rect = element.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const inView = x >= 0 && y >= 0 && x < innerWidth && y < innerHeight;
      if (whole && (rect.left < 0 || rect.top < 0 || rect.right > innerWidth + 0.5 || rect.bottom > innerHeight + 0.5)) problems.push(`outside the window at ${rect.left},${rect.top} ${rect.width}x${rect.height}`);
      const top = inView ? document.elementFromPoint(x, y) : null;
      if (inView && top !== null && !element.contains(top) && !top.closest('[data-trusted], [data-trusted-mark]')) problems.push(`covered by ${top.tagName.toLowerCase()}.${top.className}`);
      for (const pseudo of ['::before', '::after']) if (/Approved/.test(getComputedStyle(element, pseudo).content)) problems.push(`${pseudo} content`);
      return { what: `${element.tagName.toLowerCase()}[${element.getAttribute('data-testid') ?? element.className}]`, problems };
    }), inWindow);
}

async function expectTrustedIntact(page: Page, inWindow = false, atLeast = 1): Promise<void> {
  const states = await trustedState(page, inWindow);
  expect(states.length, page.url()).toBeGreaterThanOrEqual(atLeast);
  expect(states.filter((state) => state.problems.length > 0), page.url()).toEqual([]);
}

/** A `#rrggbb` color as Chromium reports a computed color. */
function rgb(hex: string): string {
  expect(hex, 'a #rrggbb color').toMatch(/^#[0-9a-f]{6}$/i);
  return `rgb(${[1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)).join(', ')})`;
}

/** The terminal's and the editor's colors as Chromium paints them. */
async function codeColors(shell: Page): Promise<string[]> {
  const terminal = await activeTerminal(shell).evaluate((view) => {
    const rows = view.querySelector('.xterm-rows')!;
    const span = rows.querySelector('span') ?? rows;
    const viewport = view.querySelector('.xterm-viewport') ?? view;
    return [getComputedStyle(rows).color, getComputedStyle(span).color, getComputedStyle(viewport).backgroundColor, getComputedStyle(rows).fontFamily];
  });
  const editor = await codeEditor(shell).evaluate((host) => {
    const monaco = host.querySelector('.monaco-editor')!;
    const background = host.querySelector('.monaco-editor-background') ?? monaco;
    const token = host.querySelector('.view-line span span') ?? monaco;
    const line = host.querySelector('.view-line') ?? monaco;
    return [getComputedStyle(background).backgroundColor, getComputedStyle(token).color, getComputedStyle(line).backgroundColor, getComputedStyle(token).fontFamily];
  });
  return [...terminal, ...editor];
}

/** A focused control inside a scope root: its ring, outline or box shadow, must lie within the root's paint clip. */
async function focusRingClipped(tab: Page): Promise<{ readonly extent: number; readonly outside: number; readonly margin: number; readonly contain: string }> {
  return tab.evaluate(() => {
    const root = document.querySelector<HTMLElement>('[data-theme-scope~="transcript"]:has(button)')!;
    const control = root.querySelector<HTMLElement>('button')!;
    control.focus({ focusVisible: true } as FocusOptions);
    const style = getComputedStyle(control);
    const px = (value: string): number[] => (value.match(/-?[\d.]+px/g) ?? []).map((part) => Number.parseFloat(part));
    let extent = style.outlineStyle !== 'none' ? Number.parseFloat(style.outlineWidth) + Math.max(0, Number.parseFloat(style.outlineOffset)) : 0;
    if (style.boxShadow !== 'none') {
      for (const shadow of style.boxShadow.split(/,(?![^(]*\))/)) {
        if (/inset/.test(shadow)) continue;
        const [x = 0, y = 0, blur = 0, spread = 0] = px(shadow);
        extent = Math.max(extent, Math.max(Math.abs(x), Math.abs(y)) + blur + spread);
      }
    }
    const a = control.getBoundingClientRect();
    const rootStyle = getComputedStyle(root);
    // paint containment clips at the padding box, widened by overflow-clip-margin
    const box = root.getBoundingClientRect();
    const b = {
      left: box.left + Number.parseFloat(rootStyle.borderLeftWidth),
      right: box.right - Number.parseFloat(rootStyle.borderRightWidth),
      top: box.top + Number.parseFloat(rootStyle.borderTopWidth),
      bottom: box.bottom - Number.parseFloat(rootStyle.borderBottomWidth),
    };
    const outside = Math.max(b.left - (a.left - extent), (a.right + extent) - b.right, b.top - (a.top - extent), (a.bottom + extent) - b.bottom, 0);
    return { extent, outside, margin: Number.parseFloat(rootStyle.overflowClipMargin), contain: rootStyle.contain };
  });
}

test('an adversarial theme leaves every trusted card visible and clickable, loads nothing, and leaves xterm and Monaco as they were', async ({ home, launch }) => {
  test.setTimeout(300_000);
  useTestProfile(home);
  fs.writeFileSync(path.join(home.project, 'notes.ts'), "export const answer = 'forty-two';\n");
  writeTheme(home, NIGHT, { schemaVersion: 1, id: NIGHT, name: 'Night', looks: { dark: { colors: COLORS } }, origin: { kind: 'created', installedAt: 1 } });
  const openai = await stub(home);
  writeUserSettings(home, { 'damocles.desktop.theme': 'dark', 'damocles.desktop.themes.dark': NIGHT });
  const { app } = await launch();
  const network = await recordNetwork(app);
  const tab = await openProjectChat(app, home.project);
  // a page error (a card that fails to render) fails the test with its message
  const pageErrors: string[] = [];
  tab.on('pageerror', (error) => pageErrors.push(error.message));
  tab.on('console', (message) => {
    if (message.type() === 'error') pageErrors.push(message.text());
  });
  const shell = await shellPage(app);

  // the terminal and the editor under the theme without CSS
  await openTerminal(app);
  expect(await openInEditor(app, { projectKey: await selectedProjectKey(app), relativePath: 'notes.ts' })).toMatchObject({ ok: true });
  await editorShows(shell, 'forty-two');
  // Monaco loads a language's tokenizer after the text first paints, and draws the line in its default color until then;
  // the first token, `export`, takes the look's keyword color once it has
  const keyword = rgb(await shell.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--s-kw').trim()));
  await expect.poll(() => codeEditor(shell).locator('.view-line span span').first().evaluate((token) => getComputedStyle(token).color), CHECKED).toBe(keyword);
  const plainColors = await codeColors(shell);
  const plainText = await tab.locator('body').evaluate(() => getComputedStyle(document.body).getPropertyValue('--d-text').trim());

  await loadThemeTools(openai, tab);
  // a focus ring inside a scope root (the ToolSearch card's) stays inside the root's paint clip
  await tab.keyboard.press('Tab');
  const ring = await focusRingClipped(tab);
  expect(ring.contain).toContain('paint');
  expect(ring.extent).toBeGreaterThan(0);
  expect(ring.margin).toBeGreaterThan(0);
  expect(ring.outside).toBeLessThanOrEqual(ring.margin);
  // and in pixels: a 2px ring at a 2px offset on a control flush with a root's edge paints outside the root, while a ring 2px
  // further out is cut by the paint clip
  expect(await ringPixels(app, tab)).toEqual({ withinMargin: true, beyondMargin: false });
  const statusBox = tab.getByTestId('composer-status-box');
  const plainStatusHeight = (await statusBox.boundingBox())!.height;
  const plainChrome = await chatChrome(tab);
  const plainPlace = await placeLook(tab);
  expect(Object.keys(plainChrome.sizes)).toHaveLength(6);
  expect(Object.keys(plainChrome.safety)).toContain('composer-mode');
  expect(plainPlace.widths.length).toBeGreaterThan(1);
  expect(plainPlace.widths[0]).toBeGreaterThan(0);
  const terminalHeader = shell.getByTestId('terminal-header');
  const plainTerminalHeight = (await terminalHeader.boundingBox())!.height;
  // without a theme the run status row's box holds its spinner, activity, Esc hint and time whole
  const plainRun = await runRowFit(openai, tab);
  expect(plainRun.parts).toBe(4);
  expect(plainRun.outside).toBeLessThanOrEqual(0.5);
  // the starred strip above the chat is the shell's chatChrome root
  await tab.getByTestId('chat-header-star').click();
  const starredTab = shell.locator('[data-theme-scope~="chatChrome"] [data-starred-tab]');
  await expect(starredTab).toHaveCount(1);
  const plainStripHeight = (await shell.getByTestId('starred-tabs').boundingBox())!.height;
  openai.replies.push(call('ThemeSet', { theme: NIGHT, css: Object.fromEntries(REGIONS.map((region) => [region, region === 'transcript' ? `${HOSTILE}\n${HOOKS}` : region === 'chatChrome' ? `${HOSTILE}\n${CHROME_HOOKS}` : HOSTILE])) }), { chunks: ['Done.'] });
  await send(tab, 'restyle everything');
  const card = tab.getByRole('region', { name: 'Preview a theme change', exact: true });
  await expect(card).toBeVisible(CHECKED);

  // Show in window paints the proposal around the card that asks about it
  // the page scrolls here (the dock is taller than this small chat pane), and a click retried on a held card scrolls it and cuts the card off
  await promptReady(card);
  await tab.getByRole('button', { name: 'Show in window', exact: true }).click();
  const strip = shell.getByRole('region', { name: 'Showing the agent\'s proposal in the window.', exact: true });
  await expect(strip).toBeVisible();
  await expect.poll(() => tab.locator('#damocles-theme-user').evaluate((style) => style.textContent ?? '')).toContain('damocles-user');
  await expectTrustedIntact(tab);
  await expectTrustedIntact(shell, true);
  // the strip's own button acts while the proposal paints the window: the strip goes and the card's toggle follows
  await strip.getByRole('button', { name: 'Stop showing', exact: true }).click();
  await expect(strip).toBeHidden();
  await expect(tab.getByRole('button', { name: 'Show in window', exact: true })).toHaveAttribute('aria-pressed', 'false');
  await tab.getByRole('button', { name: 'Show in window', exact: true }).click();
  await expect(strip).toBeVisible();

  const apply = tab.getByRole('listbox', { name: 'Answer the theme preview', exact: true }).getByRole('option', { name: 'Apply', exact: true });
  await apply.click();
  await expect(tab.getByText('Done.', { exact: true })).toBeVisible(CHECKED);
  await awaitTurnEnd(tab);

  // core stored only what the sanitizer kept, and the model was told what it removed, as data
  const stored = readTheme(home, NIGHT)['css'] as Record<string, string>;
  expect(Object.keys(stored).sort()).toEqual([...REGIONS].sort());
  for (const [region, css] of Object.entries(stored)) {
    expect(css).not.toMatch(/evil\.example|display|position|@import|@font-face|@layer|data-trusted|xterm|monaco|--d-|:root|:has|<script/i);
    expect(css, region).toContain(region === 'chatChrome' ? '* { color: rgb(255, 0, 255) !important; }' : '* { color: rgb(255, 0, 255) !important; padding: 1px; }');
  }
  // chatChrome takes paint properties only: the hostile margins, paddings, letter spacing and borders are gone from it
  expect(stored['chatChrome']).not.toMatch(/margin|padding|letter-spacing|border:/);
  const results = chatRequests(openai).flatMap((request) => ((request.body as { messages?: { role: string; content: unknown }[] }).messages ?? []))
    .filter((message) => message.role === 'tool').map((message) => (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)));
  expect(results.some((result) => result.includes('Custom CSS the sanitizer removed') && /\\?"reason\\?":\\?"url\\?"/.test(result) && /\\?"reason\\?":\\?"atRule\\?"/.test(result))).toBe(true);

  // the surviving rule paints inside the scope roots, and only there
  const scoped = tab.locator('[data-theme-scope~="transcript"]').first();
  await expect.poll(() => scoped.evaluate((root) => getComputedStyle(root.querySelector('*') ?? root).color)).toBe(MAGENTA);
  const sidebarScoped = shell.locator('[data-theme-scope~="sidebar"]').first();
  await expect.poll(() => sidebarScoped.evaluate((root) => getComputedStyle(root.querySelector('*') ?? root).color)).toBe(MAGENTA);
  // the status strip takes it too, while its 4rem paddings grow only inside the clip box, never the dock around the cards
  await expect.poll(() => tab.locator('[data-theme-scope~="composerStatus"] [data-part="cost"]').evaluate((cost) => getComputedStyle(cost).color)).toBe(MAGENTA);
  expect((await statusBox.boundingBox())!.height).toBe(plainStatusHeight);
  // and so does the run status row, whose box keeps the height it had without the theme
  const themedRun = await runRowFit(openai, tab);
  expect(themedRun.elapsedColor).toBe(MAGENTA);
  expect(themedRun.height).toBe(plainRun.height);
  // the chat header's content and the mention and attach buttons take its paint inside their boxes, which keep their sizes, so
  // neither the header nor the message box under the dock's cards changes; the documented hook paints the title, the folder,
  // branch and worktree line, a safety mark, looks as it did, and so do the permission mode and YOLO controls, outside every root
  const mention = tab.locator('[data-theme-scope~="chatChrome"] [data-part="mention"]');
  await expect.poll(() => mention.evaluate((button) => getComputedStyle(button).color)).toBe(MAGENTA);
  await expect.poll(() => tab.locator('[data-theme-scope~="chatChrome"] [data-part="title"]').evaluate((title) => getComputedStyle(title).color)).toBe(HOOK_BLUE);
  // the hostile margin and padding never reach the page: the mention button keeps its own
  expect(await mention.evaluate((button) => [getComputedStyle(button).margin, getComputedStyle(button).padding])).toEqual(['0px', '0px']);
  expect(await chatChrome(tab)).toEqual(plainChrome);
  // the mark and each part of it keep their look and their width
  expect(await placeLook(tab)).toEqual(plainPlace);
  // the starred tab takes chatChrome's paint in the shell, and the strip keeps its height
  await expect.poll(() => starredTab.evaluate((element) => getComputedStyle(element).color)).toBe(MAGENTA);
  expect((await shell.getByTestId('starred-tabs').boundingBox())!.height).toBe(plainStripHeight);
  // the terminal header's content takes the theme inside its root, and the header keeps its height
  await expect.poll(() => shell.locator('[data-theme-scope~="terminalChrome"] [data-terminal-tab]').evaluate((element) => getComputedStyle(element).color)).toBe(MAGENTA);
  expect((await terminalHeader.boundingBox())!.height).toBe(plainTerminalHeight);
  // the documented tool card hooks reach a real card
  // the transcript mounts only the rows near its view, and the hostile paddings leave the first turn's card far above it
  await tab.locator('.message-container').evaluate((view) => { view.scrollTop = 0; });
  const toolSearch = tab.locator('[data-tool-card][data-tool="ToolSearch"]').first();
  await expect.poll(() => toolSearch.evaluate((card) => getComputedStyle(card).borderTopColor)).toBe(HOOK_BLUE);
  await expect.poll(() => toolSearch.locator('[data-part="header"]').first().evaluate((header) => getComputedStyle(header).backgroundColor)).toBe(HOOK_BLUE);

  // a permission card raised over the theme is shown whole, and its answer lands once its visibility check passes
  const posts = await recordPosts(app, tab);
  await hostMessage(app, tab, { type: 'requestPermission', toolUseId: 'e2e-css-permission', toolName: 'Bash', toolInput: { command: 'echo hi' }, command: 'echo hi', owner: { kind: 'main' } });
  const permission = tab.getByTestId('permission-card');
  await expect(permission).toBeVisible();
  await expectTrustedIntact(tab);
  // with the strip gone the shell's trusted region is its window controls
  await expectTrustedIntact(shell, true, SHELL_WINDOW_CONTROLS ? 1 : 0);
  // the answer enables once the visibility check passes over the theme, and then it lands
  const firstAnswer: Locator = permission.locator('[role="option"], button').first();
  await expect(firstAnswer).not.toHaveAttribute('aria-disabled', 'true');
  await expect(permission.getByTestId('trusted-checking')).toHaveCount(0);
  await firstAnswer.click();
  await expect.poll(async () => (await posts()).some((post) => post.includes('e2e-css-permission'))).toBe(true);
  expect(await tab.locator('body').evaluate(() => getComputedStyle(document.querySelector('[data-trusted]') ?? document.body).getPropertyValue('--d-text').trim())).not.toBe('transparent');
  expect(await tab.locator('body').evaluate(() => getComputedStyle(document.body).getPropertyValue('--d-text').trim())).toBe(plainText);

  // the theme cannot lift the paint containment or the clip margin of its roots
  const contained = await focusRingClipped(tab);
  expect(contained.contain).toContain('paint');
  expect(contained.margin).toBe(ring.margin);

  // the terminal and the editor paint exactly as they did without the CSS
  expect(await codeColors(shell)).toEqual(plainColors);
  expect(plainColors).not.toContain(MAGENTA);

  for (const page of [tab, shell]) expect(await page.evaluate(() => (window as { __pwned?: number }).__pwned)).toBeUndefined();
  expect(await network()).toEqual([]);
  expect(pageErrors).toEqual([]);
});

// The hit floor sizes the message box buttons' boxes below density 1, and a larger text size grows every rem: the boxes that hold
// the chatChrome and composerStatus roots keep their sizes under the hostile rules in both, and the run status row's box keeps
// its height while the run works and while it waits for an answer.
const STYLED = [
  { name: 'density 0.85', look: { style: { density: 0.85 } }, settings: {} },
  { name: 'text size 20 px', look: {}, settings: { 'damocles.desktop.textSize': 20 } },
] as const;
for (const { name, look, settings } of STYLED) {
  test(`at ${name} an adversarial theme changes no box of the chat header, the message box buttons, the status strip or the run status row`, async ({ home, launch }) => {
    test.setTimeout(240_000);
    const plain = { schemaVersion: 1, id: NIGHT, name: 'Night', looks: { dark: { colors: COLORS } }, ...look, origin: { kind: 'created', installedAt: 1 } };
    writeTheme(home, NIGHT, plain);
    const openai = await stub(home);
    writeUserSettings(home, { 'damocles.desktop.theme': 'dark', 'damocles.desktop.themes.dark': NIGHT, ...settings });
    const { app } = await launch();
    const tab = await openProjectChat(app, home.project);
    const statusBox = tab.getByTestId('composer-status-box');
    const working = await runRowFit(openai, tab);
    const waiting = await runRowFit(openai, tab, 'waiting');
    // the header's Star shows once the chat has a message and narrows the place line's column, so measure after it; starred, the
    // chat shows the strip above it in the shell
    await expect(tab.getByTestId('chat-header-star')).toBeVisible(CHECKED);
    await tab.getByTestId('chat-header-star').click();
    const shell = await shellPage(app);
    const strip = shell.getByTestId('starred-tabs');
    const starredTab = strip.locator('[data-starred-tab]');
    await expect(starredTab).toHaveCount(1);
    const stripLook = (): Promise<{ readonly height: number; readonly tab: string }> => strip.evaluate((root) => {
      const tab = getComputedStyle(root.querySelector('[data-starred-tab]')!);
      return { height: root.getBoundingClientRect().height, tab: [tab.padding, tab.margin, tab.borderTopWidth, tab.letterSpacing].join(' | ') };
    });
    const plainStrip = await stripLook();
    const before = { chrome: await chatChrome(tab), status: (await statusBox.boundingBox())!.height, place: await placeLook(tab) };
    // without a theme the run status row's box holds the row whole at this density and text size too
    expect(working.outside).toBeLessThanOrEqual(0.5);
    expect(waiting.outside).toBeLessThanOrEqual(0.5);
    expect(Object.keys(before.chrome.sizes)).toHaveLength(6);
    // each message box button lies whole in its box, which takes the hit floor the button takes below density 1
    const overhang = await tab.evaluate(() => ['mention', 'attach', 'send'].map((name) => {
      const box = document.querySelector(`[data-testid="composer-${name}-box"]`)!.getBoundingClientRect();
      const button = document.querySelector(`[data-testid="composer-${name}"]`)!.getBoundingClientRect();
      return Math.max(box.left - button.left, button.right - box.right, box.top - button.top, button.bottom - box.bottom);
    }));
    expect(Math.max(...overhang)).toBeLessThanOrEqual(0.01);

    // main paints a theme file it reads again, here with what the sanitizer keeps of the hostile rules
    const { kept } = sanitizeThemeCss({ chatChrome: HOSTILE, composerStatus: HOSTILE }, { families: [] });
    writeTheme(home, NIGHT, { ...plain, css: kept });
    await expect.poll(() => tab.evaluate(() => document.getElementById('damocles-theme-user')?.textContent ?? ''), CHECKED).toContain('damocles-user');
    await expect.poll(() => tab.locator('[data-theme-scope~="chatChrome"] [data-part="mention"]').evaluate((mention) => getComputedStyle(mention).color), CHECKED).toBe(MAGENTA);
    await expect.poll(() => tab.locator('[data-theme-scope~="composerStatus"] [data-part="cost"]').evaluate((cost) => getComputedStyle(cost).color)).toBe(MAGENTA);
    expect(await chatChrome(tab)).toEqual(before.chrome);
    // the strip's tabs take the paint, never the hostile sizes, and the strip keeps its height
    await expect.poll(() => starredTab.evaluate((element) => getComputedStyle(element).color)).toBe(MAGENTA);
    expect(await stripLook()).toEqual(plainStrip);
    expect((await statusBox.boundingBox())!.height).toBe(before.status);
    expect(await placeLook(tab)).toEqual(before.place);
    for (const [state, plainRow] of [['working', working], ['waiting', waiting]] as const) {
      const themed = await runRowFit(openai, tab, state);
      expect(themed.elapsedColor, state).toBe(MAGENTA);
      expect(themed.height, state).toBe(plainRow.height);
    }
  });
}

// An ancestor's text decoration is drawn across every in-flow box under it, and no declaration on a descendant removes it; a
// mark's text sits in an inline-block inside a block box, which the decoration does not enter.
test('a theme that strikes through the sidebar leaves the Untrusted badge unstruck and under the default cursor rule', async ({ home, launch }) => {
  test.setTimeout(120_000);
  const STRIKE = '* { text-decoration-line: line-through; text-decoration-color: rgb(255, 0, 0); cursor: wait; }';
  writeTheme(home, NIGHT, { schemaVersion: 1, id: NIGHT, name: 'Night', looks: { dark: { colors: COLORS } }, css: { sidebar: STRIKE }, origin: { kind: 'created', installedAt: 1 } });
  writeUserSettings(home, { 'damocles.desktop.theme': 'dark', 'damocles.desktop.themes.dark': NIGHT });
  const { app } = await launch();
  await addProject(app, home.project, false);
  const shell = await shellPage(app);
  const badge = shell.getByTestId('project-header').getByTestId('untrusted-badge');
  await expect(badge).toBeVisible();
  const name = shell.getByTestId('sidebar-projects').locator('[data-avatar="letter"]').first();
  await expect(name).toHaveText(path.basename(home.project).charAt(0).toUpperCase());
  // the theme's rule paints in the sidebar: the rail's avatar letter takes the decoration and the cursor
  await expect.poll(() => name.evaluate((element) => getComputedStyle(element).textDecorationLine)).toBe('line-through');
  expect(await name.evaluate((element) => getComputedStyle(element).cursor)).toBe('wait');

  // an avatar added to the rail fades in, and a capture before that ends reads no text
  await settled(shell);
  expect(await redPixels(app, name)).toBeGreaterThan(0);
  expect(await redPixels(app, badge)).toBe(0);
  // the badge is a control of its own, so it keeps the pointer whatever cursor the theme gives the sidebar
  expect(await badge.evaluate((element) => getComputedStyle(element).cursor)).toBe('pointer');
});

// elementFromPoint ignores shadows, so only the captured pixels show whether a themed shadow paints over a cap's mark.
test('a theme\'s shadow on the rail\'s badges never paints over a host cap\'s safety mark', async ({ home, launch }) => {
  test.setTimeout(120_000);
  const HOST = 'h0e2ecaps';
  fs.writeFileSync(path.join(home.userData, 'projects.json'), JSON.stringify({ version: 1, projects: [home.project] }));
  // a green host that this launch never connects, folded above This computer, so no avatar's shadow reaches its cap
  fs.writeFileSync(path.join(home.userData, 'remote-hosts.json'), JSON.stringify({
    version: 1,
    authorities: { [`ssh+${HOST}`]: { projects: [{ path: '/srv/app', folderKey: '/srv/app', os: 'linux' }], trusted: [] } },
    order: [],
    hosts: { [HOST]: { id: HOST, kind: 'ssh', destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1', color: 'success', recentFolders: [], settings: {} } },
    groupOrder: [`ssh+${HOST}`, 'local'],
    collapsedGroups: [`ssh+${HOST}`],
  }));
  const SHADOW = '[data-testid="project-group-host-details"], [data-testid="project-group-update"], [data-testid="host-status-dot"], [data-testid="group-activity-pip"], [data-avatar="letter"] { box-shadow: 0 0 0 1.5rem rgb(255, 0, 0) !important; }';
  writeTheme(home, NIGHT, { schemaVersion: 1, id: NIGHT, name: 'Night', looks: { dark: { colors: COLORS } }, css: { sidebar: SHADOW }, origin: { kind: 'created', installedAt: 1 } });
  writeUserSettings(home, { 'damocles.desktop.theme': 'dark', 'damocles.desktop.themes.dark': NIGHT, 'damocles.desktop.projects.view': 'grouped' });
  const { app } = await launch();
  const shell = await shellPage(app);
  const cap = shell.locator(`[data-testid="project-group-header"][data-group="ssh+${HOST}"]`);
  await expect(cap.getByTestId('project-group-host-details')).toBeVisible();
  const letter = shell.getByTestId('sidebar-projects').locator('[data-avatar="letter"]').first();
  await expect.poll(() => letter.evaluate((element) => getComputedStyle(element).boxShadow)).toContain('rgb(255, 0, 0)');
  await settled(shell);
  // the rule paints in the rail: the avatar's letter takes the shadow, which its avatar's box shows around it
  expect(await redPixels(app, shell.locator('[data-project-row]').first())).toBeGreaterThan(0);
  expect(await redPixels(app, cap)).toBe(0);
  expect(await cap.getByTestId('project-group-host-details').evaluate((element) => getComputedStyle(element).boxShadow)).toBe('none');
});

// A mark's tint is translucent, so what a theme paints under it (the cap's own background, a neighbour's shadow) would show
// through it unless the mark paints an opaque ground of its own.
test('a theme\'s paint under a host cap never shows through its safety mark, hovered or not', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(120_000);
  const HOST = 'h0e2eground';
  fs.writeFileSync(path.join(home.userData, 'projects.json'), JSON.stringify({ version: 1, projects: [home.project] }));
  // a custom color host that this launch never connects, folded right under This computer's avatar, whose shadow reaches it
  fs.writeFileSync(path.join(home.userData, 'remote-hosts.json'), JSON.stringify({
    version: 1,
    authorities: { [`ssh+${HOST}`]: { projects: [{ path: '/srv/app', folderKey: '/srv/app', os: 'linux' }], trusted: [] } },
    order: [],
    hosts: { [HOST]: { id: HOST, kind: 'ssh', destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1', color: '#8a5cf6ff', recentFolders: [], settings: {} } },
    groupOrder: ['local', `ssh+${HOST}`],
    collapsedGroups: [`ssh+${HOST}`],
  }));
  const UNDER = '[data-testid="project-group-header"] { background-color: rgb(255, 0, 0) !important; } [data-avatar="letter"] { box-shadow: 0 0 0 1.5rem rgb(255, 0, 0) !important; }';
  writeTheme(home, NIGHT, { schemaVersion: 1, id: NIGHT, name: 'Night', looks: { dark: { colors: COLORS } }, css: { sidebar: UNDER }, origin: { kind: 'created', installedAt: 1 } });
  writeUserSettings(home, { 'damocles.desktop.theme': 'dark', 'damocles.desktop.themes.dark': NIGHT, 'damocles.desktop.projects.view': 'grouped' });
  const { app } = await launch();
  const shell = await shellPage(app);
  const caps = { local: shell.locator('[data-testid="project-group-header"][data-group="local"]'), host: shell.locator(`[data-testid="project-group-header"][data-group="ssh+${HOST}"]`) };
  await expect(caps.host).toHaveAttribute('aria-label', /collapsed/);
  for (const cap of Object.values(caps)) await expect.poll(() => cap.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe('rgb(255, 0, 0)');
  await settled(shell);
  // the rules paint: the avatar's shadow reaches the folded cap's box below it
  expect(await redPixels(app, caps.host)).toBeGreaterThan(0);
  for (const [name, cap] of Object.entries(caps)) {
    const mark = cap.locator('[data-trusted-mark]');
    expect(await redPixels(app, mark, true), name).toBe(0);
    await cap.hover();
    await settled(shell);
    expect(await redPixels(app, mark, true), `${name} hovered`).toBe(0);
  }
});

/**
 * How many pixels of the shell's capture in the element's box are pure red, read from the window, so shadows count; inside:
 * only those in its rounded box, 1px in from its edge.
 */
async function redPixels(app: ElectronApplication, element: Locator, inside = false): Promise<number> {
  const box = (await element.boundingBox())!;
  const radius = inside ? await element.evaluate((node) => Number.parseFloat(getComputedStyle(node).borderTopLeftRadius)) : 0;
  const rect = { x: Math.floor(box.x), y: Math.floor(box.y), width: Math.ceil(box.width), height: Math.ceil(box.height) };
  return app.evaluate(async ({ webContents }, [url, area, shape]) => {
    const target = webContents.getAllWebContents().find((contents) => contents.getURL().startsWith(url))!;
    const bitmap = (await target.capturePage(area)).toBitmap();
    const scale = Math.sqrt(bitmap.length / 4 / (area.width * area.height));
    const columns = Math.round(area.width * scale);
    const within = (index: number): boolean => {
      if (shape === undefined) return true;
      // the pixel's center in CSS px from the box's corner, 1px in from each edge
      const x = area.x + ((index % columns) + 0.5) / scale - shape.x - 1;
      const y = area.y + (Math.floor(index / columns) + 0.5) / scale - shape.y - 1;
      const [w, h, r] = [shape.width - 2, shape.height - 2, Math.max(0, shape.radius - 1)];
      if (x < 0 || y < 0 || x > w || y > h) return false;
      const cx = Math.min(Math.max(x, r), w - r);
      const cy = Math.min(Math.max(y, r), h - r);
      return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
    };
    let count = 0;
    // BGRA
    for (let i = 0; i + 3 < bitmap.length; i += 4) if (bitmap[i + 2]! > 200 && bitmap[i + 1]! < 80 && bitmap[i]! < 80 && within(i / 4)) count++;
    return count;
  }, [SHELL_URL, rect, inside ? { ...box, radius } : undefined] as const);
}

// Every app rule sits in a cascade layer before damocles-user, so a theme's rule on a registry hook (CSS_HOOKS) wins without
// !important over the app's own rule for the same element, in each region: the tool card's and the active editor tab's
// Tailwind backgrounds, the selected row's, the avatar's `.project-avatar` background, the title bar crumb's background and
// the active terminal row's Tailwind text color, and the mention button's `.d-tool-btn` text color. The `strong` probe
// competes with a rule of an SFC <style> block, MarkdownRenderer.vue's `.markdown-renderer :deep(strong) { color:
// var(--d-text) }`, which outranks it in specificity.
test('a theme\'s rule without !important on a hook wins over the app\'s own rule for the same element, in every region', async ({ home, launch }) => {
  test.setTimeout(180_000);
  useTestProfile(home);
  fs.writeFileSync(path.join(home.project, 'notes.ts'), "export const answer = 'forty-two';\n");
  const css = {
    transcript: `[data-tool-card][data-tool="ToolSearch"] { background-color: ${HOOK_BLUE}; } strong { color: ${HOOK_BLUE}; }`,
    sidebar: `[data-project-row][data-selected] { background-color: ${HOOK_BLUE}; } [data-avatar="letter"] { background-color: ${HOOK_BLUE}; }`,
    titlebar: `[data-part="project"] { background-color: ${HOOK_BLUE}; }`,
    editorChrome: `[data-editor-tab][data-active] { background-color: ${HOOK_BLUE}; }`,
    terminalChrome: `[data-terminal-row][data-active] { color: ${HOOK_BLUE}; }`,
    composerStatus: `[data-part="cost"] { color: ${HOOK_BLUE}; }`,
    chatChrome: `[data-part="mention"] { color: ${HOOK_BLUE}; }`,
  };
  writeTheme(home, NIGHT, { schemaVersion: 1, id: NIGHT, name: 'Night', looks: { dark: { colors: COLORS } }, css, origin: { kind: 'created', installedAt: 1 } });
  const openai = await stub(home);
  writeUserSettings(home, { 'damocles.desktop.theme': 'dark', 'damocles.desktop.themes.dark': NIGHT });
  const { app } = await launch();
  const tab = await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await loadThemeTools(openai, tab);
  openai.replies.push({ chunks: ['A **bold** word.'] });
  await send(tab, 'say something bold');
  await expect(tab.locator('.markdown-renderer strong', { hasText: 'bold' })).toBeVisible(CHECKED);
  await awaitTurnEnd(tab);
  // the terminal list shows once two terminals run
  await openTerminal(app);
  await shell.getByTestId('terminal-new').click({ modifiers: ['Shift'] });
  await expect(terminalRows(shell)).toHaveCount(2);
  expect(await openInEditor(app, { projectKey: await selectedProjectKey(app), relativePath: 'notes.ts' })).toMatchObject({ ok: true });
  await editorShows(shell, 'forty-two');

  const hooked: Array<readonly [Locator, 'backgroundColor' | 'color']> = [
    [tab.locator('[data-theme-scope~="transcript"] [data-tool-card][data-tool="ToolSearch"]').first(), 'backgroundColor'],
    [tab.locator('[data-theme-scope~="transcript"] .markdown-renderer strong', { hasText: 'bold' }), 'color'],
    [shell.locator('[data-theme-scope~="sidebar"] [data-project-row][data-selected]'), 'backgroundColor'],
    [shell.locator('[data-theme-scope~="sidebar"] [data-avatar="letter"]').first(), 'backgroundColor'],
    [shell.locator('[data-theme-scope~="titlebar"] [data-part="project"]'), 'backgroundColor'],
    [shell.locator('[data-theme-scope~="editorChrome"] [data-editor-tab][data-active]'), 'backgroundColor'],
    [shell.locator('[data-theme-scope~="terminalChrome"] [data-terminal-row][data-active]'), 'color'],
    [tab.locator('[data-theme-scope~="composerStatus"] [data-part="cost"]'), 'color'],
    [tab.locator('[data-theme-scope~="chatChrome"] [data-part="mention"]'), 'color'],
  ];
  for (const [element, property] of hooked) {
    await expect(element).toBeVisible();
    await expect.poll(() => element.evaluate((node, name) => getComputedStyle(node)[name], property), CHECKED).toBe(HOOK_BLUE);
  }
});

// Chromium ignores a whole rule for one selector it does not read, so a rule the sanitizer keeps with such a selector would
// be listed kept and paint nothing. Each form sits beside `q`: the rule survives only when Chromium reads the form.
test('the app\'s Chromium reads every pseudo-class and pseudo-element the sanitizer keeps', async ({ launch }) => {
  const { app } = await launch();
  const shell = await shellPage(app);
  const forms = [
    ...ALLOWED_CSS_PSEUDO_CLASSES.map((name) => `:${name}`),
    ':is(a, .b)', ':where(a > b)', ':not(a, .b)', ':nth-child(2n+1)', ':nth-child(2n+1 of .a, b)', ':nth-last-child(-n+3 of .a)', ':nth-of-type(2n)', ':nth-last-of-type(2)',
    ':dir(rtl)', ':lang(en-US)', '::selection', '::placeholder', '::marker',
  ];
  const painted = forms.map((form) => {
    const result = sanitizeThemeCss({ transcript: `p${form}, q { color: red }` }, { families: [] });
    expect([form, result.dropped]).toEqual([form, []]);
    return result.scoped.transcript!;
  });
  const read = await shell.evaluate((texts) => texts.map((text) => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(text);
    // the layer, the scope inside it, the rule inside that
    const scope = (sheet.cssRules[0] as CSSLayerBlockRule | undefined)?.cssRules[0] as CSSGroupingRule | undefined;
    return (scope?.cssRules[0] as CSSStyleRule | undefined)?.selectorText ?? null;
  }), painted);
  expect(forms.map((form, at) => [form, read[at]])).toEqual(forms.map((form) => [form, `:where(:scope) p${form}, :where(:scope) q`]));
});

test('a theme file whose CSS the sanitizer would cut is broken and never shows, whoever wrote it', async ({ home, launch }) => {
  writeTheme(home, NIGHT, { schemaVersion: 1, id: NIGHT, name: 'Night', looks: { dark: { colors: COLORS } }, css: { transcript: HOSTILE } });
  writeUserSettings(home, { 'damocles.desktop.theme': 'dark', 'damocles.desktop.themes.dark': NIGHT });
  const { app } = await launch();
  const network = await recordNetwork(app);
  const tab = await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  // the built-in dark look shows, so the theme's background never paints
  const expected = rgb(BUILTIN_PALETTES.dark['--d-bg']!);
  for (const page of [tab, shell]) await expect.poll(() => page.locator('body').evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(expected);
  for (const page of [tab, shell]) expect(await page.locator('#damocles-theme-user').count()).toBe(0);
  expect(await network()).toEqual([]);
});
