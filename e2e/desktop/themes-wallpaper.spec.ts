import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { activeChat, expect, nextChat, test } from './support/fixtures';
import { writeUserSettings, type HermeticHome } from './support/hermetic';
import { onMainWindow, selectedProjectKey, shellPage, shellState } from './support/shell';
import { openProjectChat, settled } from './support/screenshots';
import { setContentSize } from './support/settings';
import { editorShows, openInEditor, toggleTerminal } from './support/editor';
import { answerOpenDialog, clickMenu } from './support/ui';
import { seedStoredChat } from './support/journeys';
import { clickChat, clickRowAction, holdDraft, readyShell } from './support/shell-ui';
import { activeTerminal, openTerminal, TEST_PROFILE } from './support/terminal';
import { splitTool, toolPane } from './support/dock';
import { alpha, cssToken, HOOKS, openThemeEditor, pinNativeTheme, readTheme, skipWithoutGpuCompositing, storeBlob, THEME_EDITOR_URL, themeDir, themeDockView, trustedToken, windowShowsWallpapers, writeTheme } from './support/themes';
import { png } from '../../src/shared/themes/testing/image-fixtures';
import { contrastOverHeader, contrastOverImage, headerAlpha, PANE_TEXT, readableDim, type ImageStats } from '../../src/shared/themes/wallpapers';
import { AA } from '../../src/shared/themes/contrast';
import { TEXT_SIZE_RANGE } from '../../src/shared/themes/style';

// Still wallpapers (docs/invariants.md "Desktop themes"): one layer under the shell's panes, regions measured from the panes in
// the frame they change, a see-through chat view only while the chat panel has a wallpaper, transparent Monaco and xterm only
// then, readable text over the image, and the conditions that turn wallpapers off. Every launch has main's e2e hooks, which
// say whether this host composites on the GPU; a test that expects a wallpaper pins the OS's forced colors and reduced
// transparency off first, since either on the host would turn wallpapers off or their surfaces opaque.

const ID = '6e0c1a4e-2b7d-4c1e-8a2f-5d6e7f809a1c';
const COLORS = { background: '#0b1020', panel: '#10172a', text: '#e4ecf5', accent: '#5ee6b0', success: '#4fd18b', warning: '#f2c14e', danger: '#ff6b7a', info: '#8ab4ff' };
const PANELS = ['titlebar', 'sidebar', 'chat', 'editor', 'terminal'] as const;
const HOST_NEUTRAL = { inForcedColorsMode: false, prefersReducedTransparency: false };

interface Image { readonly sha: string; readonly bytes: Buffer; readonly asset: Record<string, unknown> }

// Aurora's two wallpapers as its theme.json names them: Night for the dark look, Dawn for the light one.
const AURORA = path.resolve(import.meta.dirname, '..', '..', 'resources', 'themes', 'damocles-aurora');
function auroraImage(look: 'dark' | 'light'): Image {
  const theme = JSON.parse(fs.readFileSync(path.join(AURORA, 'theme.json'), 'utf8')) as { looks: Record<string, { wallpapers: { span: { asset: string } }[] }>; assets: Record<string, Record<string, unknown>> };
  const sha = theme.looks[look]!.wallpapers[0]!.span.asset;
  return { sha, bytes: fs.readFileSync(path.join(AURORA, `${sha}.png`)), asset: theme.assets[sha]! };
}
const NIGHT = (): Image => auroraImage('dark');
const DAWN = (): Image => auroraImage('light');

type WallpaperSet = Record<string, unknown>;

/** Stores the image as core stores a blob and makes the theme with `set` the preferred dark look. */
function useWallpaper(home: HermeticHome, image: Image, set: WallpaperSet, look: Record<string, unknown> = {}, settings: Record<string, unknown> = {}): void {
  storeBlob(home, image.bytes);
  writeTheme(home, ID, {
    schemaVersion: 1, id: ID, name: 'Walled', origin: { kind: 'created', installedAt: 1 },
    looks: { dark: { colors: COLORS, wallpapers: [set], ...look } },
    assets: { [image.sha]: image.asset },
  });
  writeUserSettings(home, { 'damocles.desktop.theme': 'dark', 'damocles.desktop.themes.dark': ID, ...settings });
}

const span = (sha: string, dim: number, blur = 0): WallpaperSet => ({ span: { asset: sha, panels: PANELS, fit: 'fill' }, spanLook: Object.fromEntries(PANELS.map((panel) => [panel, { dim, blur }])) });

async function regions(app: ElectronApplication): Promise<number> {
  return (await shellState(app)).wallpapers?.length ?? 0;
}

async function background(page: Page, selector: string): Promise<string> {
  return page.locator(selector).first().evaluate((element) => getComputedStyle(element).backgroundColor);
}

const bodyAlpha = async (page: Page): Promise<number> => alpha(await background(page, 'body'));

/** An opaque background as `#rrggbb`, read from a pixel, since a relative color and a hex one serialize apart. */
async function opaqueBackground(page: Page, selector: string): Promise<string> {
  return hexOf(page, await background(page, selector));
}

/**
 * Starts recording from a ResizeObserver made after the layer's. The layer keeps the one observer it made at mount for its
 * whole life, and observers are told in the order they were made, so this runs after the layer placed its regions in the
 * same frame: each region's rectangle against its pane's, and where its image's corner sits in window pixels.
 */
async function recordFrames(shell: Page): Promise<void> {
  await shell.evaluate(() => {
    const frames: Array<{ panel: string; dx: number; dy: number; dw: number; dh: number; ix: number; iy: number }[]> = [];
    (window as unknown as { __frames: typeof frames }).__frames = frames;
    const sample = (): void => {
      const frame = [...document.querySelectorAll<HTMLElement>('[data-wallpaper-region]')].filter((region) => !region.hidden).map((region) => {
        const panel = region.dataset['wallpaperRegion']!;
        const pane = document.querySelector<HTMLElement>(`[data-wallpaper-panel="${panel}"]`)!.getBoundingClientRect();
        const box = region.getBoundingClientRect();
        const image = region.firstElementChild as HTMLElement;
        const inset = Number.parseFloat(image.style.inset || '0');
        const [px, py] = image.style.backgroundPosition.split(' ').map((part) => Number.parseFloat(part));
        return { panel, dx: box.left - pane.left, dy: box.top - pane.top, dw: box.width - pane.width, dh: box.height - pane.height, ix: box.left + inset + px!, iy: box.top + inset + py! };
      });
      frames.push(frame);
    };
    const observer = new ResizeObserver(sample);
    for (const pane of document.querySelectorAll('[data-wallpaper-panel]')) observer.observe(pane);
  });
}

async function frames(shell: Page): Promise<Array<Array<{ panel: string; dx: number; dy: number; dw: number; dh: number; ix: number; iy: number }>>> {
  return shell.evaluate(() => (window as unknown as { __frames: Array<Array<{ panel: string; dx: number; dy: number; dw: number; dh: number; ix: number; iy: number }>> }).__frames);
}

async function dragSash(shell: Page, testId: string, dx: number, dy: number): Promise<void> {
  const box = (await shell.getByTestId(testId).boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await shell.mouse.move(x, y);
  await shell.mouse.down();
  await shell.mouse.move(x + dx, y + dy, { steps: 8 });
  await shell.mouse.up();
  await settled(shell);
}

// The dividers are dragged with the pointer, which another worker's window would otherwise take mid-drag.
test('one image spans the title bar, sidebar, chat, editor and terminal, lined up through window resizes and divider drags', async ({ foreground: _foreground, home, launch }) => {
  useWallpaper(home, NIGHT(), span(NIGHT().sha, 0.3));
  const { app } = await launch(HOOKS);
  await skipWithoutGpuCompositing(app);
  await pinNativeTheme(app, HOST_NEUTRAL);
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await toggleTerminal(app);
  await expect.poll(() => regions(app)).toBe(5);
  const layer = shell.getByTestId('wallpaper-layer');
  await expect(layer).toHaveAttribute('aria-hidden', 'true');
  // every pane lets the layer through
  for (const selector of ['[data-wallpaper-panel="titlebar"]', '[data-wallpaper-panel="sidebar"]', '[data-testid="grid-pane-chat"]', '[data-testid="editor-pane"]', '[data-testid="terminal-pane"]']) {
    await expect.poll(async () => alpha(await background(shell, selector)), { message: selector }).toBe(0);
  }
  // so does the tools dock: the open pane and a split one, and each one's sidebar scope root
  await splitTool(app, shell, 'search');
  for (const tool of ['files', 'search'] as const) {
    for (const target of [toolPane(shell, tool), toolPane(shell, tool).locator('[data-theme-scope~="sidebar"]')]) {
      await expect.poll(async () => alpha(await target.first().evaluate((element) => getComputedStyle(element).backgroundColor)), { message: tool }).toBe(0);
    }
  }
  // and the window's own background, which the layer paints over, stays the theme's opaque color
  expect(await cssToken(shell, '--d-bg')).toBe(COLORS.background);
  expect(alpha(await layer.locator('xpath=..').evaluate((root) => getComputedStyle(root).backgroundColor))).toBe(1);

  await recordFrames(shell);
  await setContentSize(app, 1100, 760);
  await settled(shell);
  await dragSash(shell, 'sash-side', -140, 0);
  await dragSash(shell, 'sash-bottom', 0, -90);
  await setContentSize(app, 1320, 840);
  await settled(shell);
  const recorded = await frames(shell);
  expect(recorded.length).toBeGreaterThan(4);
  for (const frame of recorded) {
    expect(frame).toHaveLength(5);
    for (const region of frame) {
      for (const delta of [region.dx, region.dy, region.dw, region.dh]) expect(Math.abs(delta), `${region.panel} follows its pane`).toBeLessThan(1);
      expect(Math.abs(region.ix - frame[0]!.ix), `${region.panel} lines up`).toBeLessThan(1);
      expect(Math.abs(region.iy - frame[0]!.iy), `${region.panel} lines up`).toBeLessThan(1);
    }
  }

  // A maximized pane glides to its new corner, which moves it without a resize: its region rests where the pane does, and
  // a pane the maximized one hides has no region.
  const offRegions = (): Promise<string[]> => shell.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-wallpaper-region]')].flatMap((region) => {
    const panel = region.dataset['wallpaperRegion']!;
    const pane = document.querySelector<HTMLElement>(`[data-wallpaper-panel="${panel}"]`)!.getBoundingClientRect();
    if (region.hidden) return pane.width > 0 && pane.height > 0 ? [`${panel} has no region`] : [];
    const box = region.getBoundingClientRect();
    const off = Math.max(Math.abs(box.left - pane.left), Math.abs(box.top - pane.top), Math.abs(box.width - pane.width), Math.abs(box.height - pane.height));
    return off < 1 ? [] : [`${panel} is ${off} px off its pane`];
  }));
  for (const pressed of ['true', 'false']) {
    await shell.getByTestId('terminal-maximize').click();
    await expect(shell.getByTestId('terminal-maximize')).toHaveAttribute('aria-pressed', pressed);
    await settled(shell);
    expect(await offRegions()).toEqual([]);
  }
});

// That main waits for the new chat's first frames before the swap is main's own logic, tested with a fake window in
// src/desktop/main/__tests__/views.test.ts; here the real views show the order of the swap.
test('the chat view is see-through only while the chat panel has a wallpaper, and a chat switch parks and shows the new chat, then places it as the old one hides, in one step', async ({ home, launch }) => {
  useWallpaper(home, NIGHT(), { panels: { chat: { asset: NIGHT().sha, fit: 'fill', dim: 0.3, blur: 0 } } });
  const { app } = await launch(HOOKS);
  await skipWithoutGpuCompositing(app);
  await pinNativeTheme(app, HOST_NEUTRAL);
  const first = await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await expect.poll(() => regions(app)).toBe(1);
  // a view has no background getter, so main records what each chat view is given from here on
  await app.evaluate(({ BaseWindow }) => {
    const given = new Map<string, string>();
    (globalThis as unknown as { __viewBackground: typeof given }).__viewBackground = given;
    for (const window of BaseWindow.getAllWindows()) {
      for (const view of window.contentView.children as Electron.WebContentsView[]) {
        const url = view.webContents?.getURL() ?? '';
        if (!url.includes('/panel/')) continue;
        const set = view.setBackgroundColor.bind(view);
        view.setBackgroundColor = (color) => {
          given.set(url, color.toLowerCase());
          set(color);
        };
      }
    }
  });
  const viewBackground = (page: Page): Promise<string | undefined> => app.evaluate((_electron, url) => (globalThis as unknown as { __viewBackground: Map<string, string> }).__viewBackground.get(url), page.url());
  // the page gets its palette in a message of its own, after main's state names the region
  await expect.poll(() => bodyAlpha(first)).toBe(0);
  // only the chat pane is see-through
  expect(alpha(await background(shell, '[data-wallpaper-panel="sidebar"]'))).toBe(1);
  await clickMenu(app, 'damocles.themes.toggleWallpapers');
  await expect.poll(() => viewBackground(first)).toBe(COLORS.background);
  await expect.poll(() => bodyAlpha(first)).toBe(1);
  expect(await regions(app)).toBe(0);
  await clickMenu(app, 'damocles.themes.toggleWallpapers');
  await expect.poll(() => viewBackground(first)).toBe('#00000000');
  await expect.poll(() => bodyAlpha(first)).toBe(0);

  // a new chat replaces this one while main records, by webContents id, how every view moves
  await holdDraft(app, first);
  const firstId = await app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find((contents) => contents.getURL() === url)!.id, first.url());
  await app.evaluate(({ WebContentsView }) => {
    const log: Array<{ readonly id: number; readonly call: string; readonly x?: number; readonly visible?: boolean }> = [];
    (globalThis as unknown as { __viewLog: typeof log }).__viewLog = log;
    const proto = WebContentsView.prototype as unknown as { setBounds(bounds: Electron.Rectangle): void; setVisible(visible: boolean): void; webContents: Electron.WebContents };
    const setBounds = proto.setBounds;
    const setVisible = proto.setVisible;
    proto.setBounds = function (this: typeof proto, bounds) {
      log.push({ id: this.webContents.id, call: 'bounds', x: bounds.x });
      setBounds.call(this, bounds);
    };
    proto.setVisible = function (this: typeof proto, visible) {
      log.push({ id: this.webContents.id, call: 'visible', visible });
      setVisible.call(this, visible);
    };
  });
  await shell.evaluate(async () => {
    const state = await window.damoclesShell!.getState();
    await window.damoclesShell!.newChat(state.selected.projectKey);
  });
  const second = await nextChat(app, [first]);
  const secondId = await app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find((contents) => contents.getURL() === url)!.id, second.url());
  await expect.poll(() => bodyAlpha(second)).toBe(0);
  const content = await onMainWindow(app, (win) => win.getContentSize()[0]!);
  const viewLog = (): Promise<Array<{ id: number; call: string; x?: number; visible?: boolean }>> => app.evaluate(() => (globalThis as unknown as { __viewLog: Array<{ id: number; call: string; x?: number; visible?: boolean }> }).__viewLog);
  await expect.poll(async () => (await viewLog()).some((entry) => entry.id === firstId && entry.call === 'visible' && entry.visible === false)).toBe(true);
  const log = (await viewLog()).filter((entry) => entry.id === firstId || entry.id === secondId);
  const parked = log.findIndex((entry) => entry.id === secondId && entry.call === 'bounds' && entry.x === content - 1);
  const shown = log.findIndex((entry) => entry.id === secondId && entry.call === 'visible' && entry.visible === true);
  const placed = log.findIndex((entry, i) => i > shown && entry.id === secondId && entry.call === 'bounds' && entry.x !== content - 1);
  const hidden = log.findIndex((entry) => entry.id === firstId && entry.call === 'visible' && entry.visible === false);
  // the new chat is parked and shown while the old one stays, then placed on the slot as the old one hides, in one step
  expect(parked, JSON.stringify(log)).toBeGreaterThanOrEqual(0);
  expect(shown, JSON.stringify(log)).toBeGreaterThan(parked);
  expect(placed, JSON.stringify(log)).toBeGreaterThan(shown);
  expect(hidden, JSON.stringify(log)).toBe(placed + 1);
  expect(log.slice(0, hidden).some((entry) => entry.id === firstId && entry.call === 'visible' && entry.visible === false)).toBe(false);

  // without a wallpaper the chat view and its page are opaque again
  await clickMenu(app, 'damocles.themes.toggleWallpapers');
  await expect.poll(() => bodyAlpha(second)).toBe(1);
  expect(await regions(app)).toBe(0);
});

test('Monaco and xterm are transparent only while their panes show a wallpaper, and sticky scroll stays on the card color', async ({ home, launch }) => {
  fs.writeFileSync(path.join(home.project, 'notes.ts'), `export function outer() {\n${Array.from({ length: 80 }, (_, i) => `  const v${i} = ${i};`).join('\n')}\n}\n`);
  const image = NIGHT();
  useWallpaper(home, image, { panels: { editor: { asset: image.sha, fit: 'fill', dim: 0.3, blur: 0 }, terminal: { asset: image.sha, fit: 'tile', dim: 0.3, blur: 0 } } }, { surfaceOpacity: 0.7 });
  const { app } = await launch(HOOKS);
  await skipWithoutGpuCompositing(app);
  await pinNativeTheme(app, HOST_NEUTRAL);
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  expect(await openInEditor(app, { projectKey: await selectedProjectKey(app), relativePath: 'notes.ts' })).toMatchObject({ ok: true });
  await toggleTerminal(app);
  await expect.poll(() => regions(app)).toBe(2);
  const editor = shell.locator('[data-testid="code-editor"] .monaco-editor').first();
  const monacoColor = (name: string): Promise<string> => editor.evaluate((element, variable) => getComputedStyle(element).getPropertyValue(variable).trim().toLowerCase(), name);
  // Monaco sets its color variables once it mounts; until then there is no color to read
  await expect.poll(() => monacoColor('--vscode-editor-background')).not.toBe('');
  await expect.poll(async () => alpha(await monacoColor('--vscode-editor-background'))).toBe(0);
  // sticky scroll and hovers keep the card color at 92% or more over the wallpaper, whatever the surface opacity
  const sticky = await monacoColor('--vscode-editorStickyScroll-background');
  expect(alpha(sticky)).toBeGreaterThanOrEqual(0.92);
  expect(alpha(sticky)).toBeLessThan(1);
  // every ground Monaco would otherwise take from the see-through editor background has the same color
  for (const name of ['editorStickyScrollGutter', 'editorStickyScrollHover', 'editorMarkerNavigation', 'editorWidget', 'editorHoverWidget', 'editorSuggestWidget']) {
    expect(await monacoColor(`--vscode-${name}-background`), name).toBe(sticky);
  }
  const viewport = shell.locator('[data-testid="terminal-pane"] .xterm-viewport').first();
  await expect.poll(async () => alpha(await viewport.evaluate((element) => getComputedStyle(element).backgroundColor))).toBe(0);

  await clickMenu(app, 'damocles.themes.toggleWallpapers');
  await expect.poll(async () => alpha(await monacoColor('--vscode-editor-background'))).toBe(1);
  await expect.poll(async () => alpha(await viewport.evaluate((element) => getComputedStyle(element).backgroundColor))).toBe(1);
});

test('the editor draws comments, line numbers and JSON keys in its panel\'s colors over a wallpaper, and the theme\'s without one', async ({ home, launch }) => {
  fs.writeFileSync(path.join(home.project, 'notes.ts'), 'export const a = 1;\n// note\n');
  fs.writeFileSync(path.join(home.project, 'data.json'), '{\n  "key": 1\n}\n');
  const image = DAWN();
  // Raise dim holds text at 4.5:1, past what the theme's comment color reads at over this image
  useWallpaper(home, image, { panels: { editor: { asset: image.sha, fit: 'fill', dim: 0.3, blur: 0 } } }, {}, { 'damocles.desktop.themes.wallpaperContrast': 'raiseDim' });
  const { app } = await launch(HOOKS);
  await skipWithoutGpuCompositing(app);
  await pinNativeTheme(app, HOST_NEUTRAL);
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  const projectKey = await selectedProjectKey(app);
  await expect.poll(() => regions(app)).toBe(1);
  // what Chromium paints and what a token computes, both as #rrggbb through a canvas
  const painted = (selector: string, text: RegExp): Promise<string> => shell.locator(selector, { hasText: text }).first().evaluate((element) => getComputedStyle(element).color).then((color) => hexOf(shell, color));
  const rootColor = async (token: string): Promise<string> => hexOf(shell, await cssToken(shell, token));
  const comment = (): Promise<string> => painted('[data-testid="code-editor"] .view-line span span', /^\/\/\snote$/);
  const lineNumber = (): Promise<string> => painted('[data-testid="code-editor"] .line-numbers:not(.active-line-number)', /^\d+$/);

  expect(await openInEditor(app, { projectKey, relativePath: 'notes.ts' })).toMatchObject({ ok: true });
  await editorShows(shell, 'note');
  // text adapts once the image's stats exist
  const statsFile = path.join(home.damoclesDir, 'themes', 'cache', image.sha, 'stats.json');
  await expect.poll(() => fs.existsSync(statsFile), { timeout: 60_000 }).toBe(true);
  // the panel's adapted values differ from the theme's, so a theme read on the page root would show here
  await expect.poll(async () => (await probeColor(shell, 'editor', {}, '--s-com')) !== (await rootColor('--s-com')), { timeout: 15_000 }).toBe(true);
  const [panelComment, panelFaint] = [await probeColor(shell, 'editor', {}, '--s-com'), await probeColor(shell, 'editor', {}, '--d-faint')];
  expect(panelFaint).not.toBe(await rootColor('--d-faint'));
  await expect.poll(comment).toBe(panelComment);
  await expect.poll(lineNumber).toBe(panelFaint);

  expect(await openInEditor(app, { projectKey, relativePath: 'data.json' })).toMatchObject({ ok: true });
  await editorShows(shell, 'key');
  await expect.poll(() => painted('[data-testid="code-editor"] .view-line span span', /^"key"$/)).toBe(await probeColor(shell, 'editor', {}, '--s-fn'));

  await clickMenu(app, 'damocles.themes.toggleWallpapers');
  await expect.poll(() => regions(app)).toBe(0);
  await expect.poll(lineNumber).toBe(await rootColor('--d-faint'));
});

// A CSS color as #rrggbb, through a canvas.
// The terminal's editor tab, which hosts its view, arrives in a later push than its placement, so the view reads its theme late.
test('a terminal moved into the editor area takes the editor panel\'s colors over its wallpaper, and the terminal panel\'s back in the panel', async ({ home, launch }) => {
  const image = DAWN();
  useWallpaper(home, image, { panels: { editor: { asset: image.sha, fit: 'fill', dim: 0.3, blur: 0 } } }, {}, {
    'damocles.desktop.themes.wallpaperContrast': 'raiseDim', 'damocles.desktop.terminal.defaultProfile': TEST_PROFILE, 'damocles.desktop.terminal.confirmOnKill': 'never',
  });
  const { app } = await launch(HOOKS);
  await skipWithoutGpuCompositing(app);
  await pinNativeTheme(app, HOST_NEUTRAL);
  await openProjectChat(app, home.project);
  const shell = await openTerminal(app);
  await expect.poll(() => regions(app)).toBe(1);
  const statsFile = path.join(home.damoclesDir, 'themes', 'cache', image.sha, 'stats.json');
  await expect.poll(() => fs.existsSync(statsFile), { timeout: 60_000 }).toBe(true);
  const rootRed = async (): Promise<string> => hexOf(shell, await cssToken(shell, '--d-ansi-1'));
  const editorRed = (): Promise<string> => probeColor(shell, 'editor', {}, '--d-ansi-1');
  // the editor panel's adapted red differs from the theme's, so a theme read outside that panel would show
  await expect.poll(async () => (await editorRed()) !== (await rootRed()), { timeout: 15_000 }).toBe(true);
  // the red xterm's DOM renderer gives its own class
  const xtermRed = (): Promise<string> => activeTerminal(shell).locator('.xterm-rows').evaluate((rows) => {
    const cell = rows.appendChild(document.createElement('span'));
    cell.className = 'xterm-fg-1';
    const color = getComputedStyle(cell).color;
    cell.remove();
    return color;
  }).then((color) => hexOf(shell, color));
  const placement = async (): Promise<string | undefined> => (await shell.evaluate(() => window.damoclesShell!.terminal.getState())).terminals[0]?.placement;
  await expect.poll(xtermRed).toBe(await rootRed());

  await clickMenu(app, 'damocles.terminal.moveToEditor');
  await expect.poll(placement).toBe('editor');
  await expect.poll(xtermRed).toBe(await editorRed());

  await clickMenu(app, 'damocles.terminal.moveToPanel');
  await expect.poll(placement).toBe('panel');
  await expect.poll(xtermRed).toBe(await rootRed());
});

async function hexOf(page: Page, color: string): Promise<string> {
  return page.evaluate((value) => {
    const context = document.createElement('canvas').getContext('2d')!;
    context.fillStyle = value;
    context.fillRect(0, 0, 1, 1);
    return `#${[...context.getImageData(0, 0, 1, 1).data.slice(0, 3)].map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
  }, color);
}

/**
 * Every element `page` paints in a header token's color at a non-zero alpha, and those of them inside another such element,
 * whose alphas would compound past the header dim's layer.
 */
async function headerCoats(page: Page): Promise<{ readonly painted: number; readonly nested: readonly string[] }> {
  return page.evaluate((tokens) => {
    const probe = document.body.appendChild(document.createElement('div'));
    const coats = new Set(tokens.map((token) => {
      probe.style.backgroundColor = `var(${token})`;
      return getComputedStyle(probe).backgroundColor;
    }).filter((color) => !/^rgba\(.*,\s*0\)$/.test(color) && color !== 'transparent'));
    probe.remove();
    const coated = (element: Element): boolean => coats.has(getComputedStyle(element).backgroundColor);
    const painted = [...document.querySelectorAll('*')].filter(coated);
    const nested = painted.filter((element) => {
      for (let up = element.parentElement; up; up = up.parentElement) if (coated(up)) return true;
      return false;
    });
    return { painted: painted.length, nested: nested.map((element) => `<${element.tagName.toLowerCase()} data-testid="${element.getAttribute('data-testid') ?? ''}" class="${element.getAttribute('class') ?? ''}">`) };
  }, ['--d-pane-chat-header', '--d-pane-editor-header', '--d-pane-terminal-header']);
}

test('a header dim lays the header\'s color over its panel\'s dim, to the total dim set, without compounding', async ({ home, launch }) => {
  fs.writeFileSync(path.join(home.project, 'notes.ts'), 'export const answer = 42;\n');
  const image = NIGHT();
  const spanLook = { titlebar: { dim: 0.85, blur: 0 }, sidebar: { dim: 0.85, blur: 0 }, chat: { dim: 0, blur: 0, headerDim: 0.85 }, editor: { dim: 0.4, blur: 0 }, terminal: { dim: 0.4, blur: 0, headerDim: 0.7 } };
  useWallpaper(home, image, { span: { asset: image.sha, panels: PANELS, fit: 'fill' }, spanLook }, {}, { 'damocles.desktop.themes.wallpaperContrast': 'warn' });
  const { app } = await launch(HOOKS);
  await skipWithoutGpuCompositing(app);
  await pinNativeTheme(app, HOST_NEUTRAL);
  const chat = await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  expect(await openInEditor(app, { projectKey: await selectedProjectKey(app), relativePath: 'notes.ts' })).toMatchObject({ ok: true });
  await toggleTerminal(app);
  await expect.poll(() => regions(app)).toBe(5);
  // warn keeps every dim as set, and a region carries the header dim its layer shows
  const shown = Object.fromEntries((await shellState(app)).wallpapers!.map((region) => [region.panel, [region.dim, region.headerDim]]));
  expect(shown).toEqual({ titlebar: [0.85, undefined], sidebar: [0.85, undefined], chat: [0, 0.85], editor: [0.4, undefined], terminal: [0.4, 0.7] });
  await expect.poll(async () => alpha(await background(chat, '[data-testid="chat-header"]'))).toBeCloseTo(headerAlpha(0.85, 0), 2);
  expect(alpha(await background(chat, 'body'))).toBe(0);
  // the editor sets no header dim, so its header shows its panel's dim alone; the terminal's lays its own layer
  await expect.poll(async () => alpha(await background(shell, '[data-testid="editor-pane"] > header'))).toBe(0);
  await expect.poll(async () => alpha(await background(shell, '[data-testid="terminal-header"]'))).toBeCloseTo(headerAlpha(0.7, 0.4), 2);
  for (const page of [chat, shell]) {
    const { painted, nested } = await headerCoats(page);
    expect(painted, page.url()).toBeGreaterThan(0);
    expect(nested, page.url()).toEqual([]);
  }
});

// The strip shows the chat pane and its open tab the header's own color, so the two read as one surface.
test('the starred strip shows the chat pane and its open tab the chat header\'s color at its header dim, an override too, with each text readable on its ground', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(240_000);
  const image = NIGHT();
  const chatOnly: WallpaperSet = { panels: { chat: { asset: image.sha, fit: 'fill', dim: 0, blur: 0, headerDim: 0.85 } } };
  useWallpaper(home, image, chatOnly);
  const ids = ['Rate-limit the /login route', 'Add a test for the 429 case'].map((title, index) => seedStoredChat(home, home.project, { title, at: new Date(Date.now() - (2 - index) * 60_000) }));
  const { app } = await launch(HOOKS);
  await skipWithoutGpuCompositing(app);
  await pinNativeTheme(app, HOST_NEUTRAL);
  await openProjectChat(app, home.project);
  const shell = await readyShell(app);
  for (const id of ids) await clickRowAction(shell, id, 'star');
  await expect.poll(async () => (await shellState(app)).starred.map((star) => star.id)).toEqual(ids);
  await clickChat(shell, ids[0]!);
  await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(ids[0]);
  const chat = await activeChat(app);
  const statsFile = path.join(home.damoclesDir, 'themes', 'cache', image.sha, 'stats.json');
  await expect.poll(() => fs.existsSync(statsFile), { timeout: 60_000 }).toBe(true);
  const stats = JSON.parse(fs.readFileSync(statsFile, 'utf8')) as ImageStats;
  await expect.poll(() => regions(app)).toBe(1);

  const strip = shell.getByTestId('starred-tabs');
  const open = strip.locator('[data-starred-tab][data-current]');
  await expect(open).toHaveAttribute('data-chat-id', ids[0]!);
  const fill = (): Promise<string> => open.getByTestId('tab-contour-fill').evaluate((path) => getComputedStyle(path).fill);
  const headerBackground = (): Promise<string> => background(chat, '[data-testid="chat-header"]');
  // the dims the window shows, which raiseDim may have raised from the stored ones once it read the image
  const shown = async (): Promise<{ readonly dim: number; readonly headerDim: number }> => {
    const region = (await shellState(app)).wallpapers!.find((each) => each.panel === 'chat')!;
    return { dim: region.dim, headerDim: region.headerDim ?? region.dim };
  };
  await expect.poll(async () => {
    const { dim, headerDim } = await shown();
    return Math.abs(alpha(await headerBackground()) - headerAlpha(headerDim, dim));
  }).toBeLessThan(0.01);
  expect(alpha(await headerBackground())).toBeGreaterThan(0);
  await expect.poll(async () => (await fill()) === (await headerBackground())).toBe(true);

  // the strip paints no coat and no border of its own: the pane's ground shows, and the header's color marks where it ends
  await shell.mouse.move(0, 0);
  const coats = await strip.evaluate((root) => [root, ...root.querySelectorAll('[role="tablist"], [role="tablist"] > div, [data-starred-tab]')].map((element) => getComputedStyle(element).backgroundColor));
  expect(coats.map(alpha)).toEqual(coats.map(() => 0));
  expect(await strip.evaluate((root) => getComputedStyle(root).borderBottomWidth)).toBe('0px');
  expect((await headerCoats(shell)).nested).toEqual([]);

  // the open tab's text reads at AA over the header's ground; the flat tabs' muted and faint text and the star over the pane's
  const { dim, headerDim } = await shown();
  const pane = (await cssToken(shell, '--d-pane-chat')).slice(0, 7);
  const layer = { color: (await cssToken(shell, '--d-pane-chat-header')).slice(0, 7), dimColor: pane, dim };
  const colorOf = async (locator: Locator): Promise<string> => hexOf(shell, await locator.evaluate((element) => getComputedStyle(element).color));
  expect(contrastOverHeader([await colorOf(open.getByTestId('starred-tab-title'))], layer, headerDim, stats)).toBeGreaterThanOrEqual(AA);
  const flat = strip.locator('[data-starred-tab]:not([data-current])');
  expect(contrastOverImage([await colorOf(flat.getByTestId('starred-tab-title'))], pane, dim, stats)).toBeGreaterThanOrEqual(AA);
  const plain = await Promise.all(PANE_TEXT.chat.map((token) => cssToken(shell, token)));
  const target = Math.min(AA, contrastOverImage(plain, pane, dim, stats));
  const faint = await hexOf(shell, await cssToken(shell, '--d-faint-text', '[data-testid="starred-tabs"]'));
  const star = await colorOf(strip.locator(':scope > span').first());
  for (const [name, color] of [['faint', faint], ['star', star]] as const) expect(contrastOverImage([color], pane, dim, stats), name).toBeGreaterThanOrEqual(target);

  // an override of the header's token colors the open tab with the header
  const override = '#0e1426';
  useWallpaper(home, image, chatOnly, { tokens: { '--d-pane-chat-header': override } });
  const rgbOf = (color: string): string => (/^rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(color) ?? []).slice(1, 4).join(',');
  await expect.poll(async () => rgbOf(await fill())).toBe([1, 3, 5].map((at) => Number.parseInt(override.slice(at, at + 2), 16)).join(','));
  await expect.poll(async () => (await fill()) === (await headerBackground())).toBe(true);
});

test('pane headers and toolbars show the wallpaper, and active tabs keep the surface opacity', async ({ home, launch }, testInfo) => {
  fs.writeFileSync(path.join(home.project, 'notes.ts'), 'export const answer = 42;\n');
  const image = NIGHT();
  useWallpaper(home, image, span(image.sha, 0.3), { surfaceOpacity: 0.7 });
  const { app } = await launch(HOOKS);
  await skipWithoutGpuCompositing(app);
  await pinNativeTheme(app, HOST_NEUTRAL);
  const chat = await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  expect(await openInEditor(app, { projectKey: await selectedProjectKey(app), relativePath: 'notes.ts' })).toMatchObject({ ok: true });
  await toggleTerminal(app);
  await expect.poll(() => regions(app)).toBe(5);
  const clear = [
    [chat, '[data-testid="chat-header"]'],
    [shell, '[data-testid="chat-gutter"] > span'],
    [shell, '[data-testid="editor-pane"] > header'],
    [shell, '[data-testid="editor-breadcrumbs"]'],
    [shell, '[data-testid="terminal-header"]'],
  ] as const;
  for (const [page, selector] of clear) await expect.poll(async () => alpha(await background(page, selector)), { message: selector }).toBe(0);
  for (const selector of ['[data-editor-tab][aria-selected="true"]', '[data-testid="terminal-tab"]']) {
    await expect.poll(async () => alpha(await background(shell, selector)), { message: selector }).toBeCloseTo(0.7, 2);
  }
  // the window controls paint the trusted --d-pane-titlebar at the alpha main computed for the title bar's dim, below opaque;
  // macOS draws native traffic lights instead, so the shell renders no window controls there
  if (process.platform === 'darwin') {
    await expect(shell.getByTestId('title-bar')).toHaveClass(/title-bar-darwin/);
    await expect(shell.locator('[data-testid="window-controls"]')).toHaveCount(0);
  } else {
    await expect.poll(async () => {
      const [backdrop, color] = await shell.locator('[data-testid="window-controls"]').evaluate((element) => [getComputedStyle(element).getPropertyValue('--backdrop-alpha'), getComputedStyle(element).backgroundColor]);
      return Number(backdrop) < 1 && Math.abs(alpha(color!) - Number(backdrop)) < 0.01;
    }).toBe(true);
  }
  await settled(shell);
  await shell.screenshot({ path: testInfo.outputPath('shell.png') });
  await chat.screenshot({ path: testInfo.outputPath('chat.png') });

  // without a wallpaper every header is its opaque panel color again
  await clickMenu(app, 'damocles.themes.toggleWallpapers');
  for (const [page, selector] of clear) await expect.poll(async () => alpha(await background(page, selector)), { message: selector }).toBe(1);
});

test('a fitted image leaves its region on the opaque pane color, and the editor\'s focus card is opaque over its wallpaper', async ({ home, launch }) => {
  fs.writeFileSync(path.join(home.project, 'notes.ts'), 'export const answer = 42;\n');
  const image = NIGHT();
  // overrides apart from --d-bg and --d-panel, between the two so every pair checkPalette holds on them passes
  const editor = '#0c1222';
  const editorHeader = '#0f1628';
  useWallpaper(home, image, { panels: { editor: { asset: image.sha, fit: 'fit', dim: 0.3, blur: 0 } } }, { tokens: { '--d-pane-editor': editor, '--d-pane-editor-header': editorHeader } });
  const { app } = await launch(HOOKS);
  await skipWithoutGpuCompositing(app);
  await pinNativeTheme(app, HOST_NEUTRAL);
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  expect(await openInEditor(app, { projectKey: await selectedProjectKey(app), relativePath: 'notes.ts' })).toMatchObject({ ok: true });
  await expect.poll(() => regions(app)).toBe(1);
  const pane = '[data-testid="editor-pane"]';
  const header = '[data-testid="editor-pane"] > header';
  await expect.poll(async () => alpha(await background(shell, pane))).toBe(0);
  // the pane token is alpha 00 here, and the ground the fitted image leaves uncovered states its own alpha
  await expect.poll(async () => alpha(await background(shell, '[data-wallpaper-region="editor"]'))).toBe(1);
  expect(await opaqueBackground(shell, '[data-wallpaper-region="editor"]')).toBe(editor);

  await shell.getByTestId('editor-focus-toggle').click();
  await expect(shell.getByTestId('editor-pane')).toHaveAttribute('data-focus-overlay', 'on');
  await expect.poll(async () => alpha(await background(shell, pane))).toBe(1);
  expect(alpha(await background(shell, header))).toBe(1);
  // the card shows its pane's own color, an override included, never --d-bg or --d-panel
  expect(await opaqueBackground(shell, pane)).toBe(editor);
  expect(await opaqueBackground(shell, header)).toBe(editorHeader);
  await shell.keyboard.press('Escape');
  await expect(shell.getByTestId('editor-pane')).not.toHaveAttribute('data-focus-overlay', /.+/);
  await expect.poll(async () => alpha(await background(shell, pane))).toBe(0);
});

test('raiseDim dims the image until the chat\'s plain text reads at 4.5:1 over its luminance percentiles; warn keeps the dim', async ({ home, launch }) => {
  const image = DAWN();
  useWallpaper(home, image, span(image.sha, 0));
  const { app } = await launch(HOOKS);
  await skipWithoutGpuCompositing(app);
  await pinNativeTheme(app, HOST_NEUTRAL);
  const tab = await activeChat(app);
  // core asks main's theme renderer to decode and measure the image, and writes what it found
  const statsFile = path.join(home.damoclesDir, 'themes', 'cache', image.sha, 'stats.json');
  await expect.poll(() => fs.existsSync(statsFile), { timeout: 60_000 }).toBe(true);
  expect(fs.existsSync(path.join(home.damoclesDir, 'themes', 'cache', image.sha, 'thumb-480.webp'))).toBe(true);
  const stats = JSON.parse(fs.readFileSync(statsFile, 'utf8')) as ImageStats;
  const texts = await Promise.all(PANE_TEXT.chat.map((token) => cssToken(tab, token)));
  const bg = await cssToken(tab, '--d-bg');
  expect(contrastOverImage(texts, bg, 0, stats)).toBeLessThan(4.5);
  await expect.poll(async () => (await shellState(app)).wallpapers?.find((region) => region.panel === 'chat')?.dim ?? 0, { timeout: 15_000 }).toBeGreaterThan(0);
  const chat = (await shellState(app)).wallpapers!.find((region) => region.panel === 'chat')!;
  expect(contrastOverImage(texts, bg, chat.dim, stats)).toBeGreaterThanOrEqual(4.5);
  expect(contrastOverImage(texts, bg, chat.dim - 0.01, stats)).toBeLessThan(4.5);

  writeUserSettings(home, { 'damocles.desktop.theme': 'dark', 'damocles.desktop.themes.dark': ID, 'damocles.desktop.themes.wallpaperContrast': 'warn' });
  await expect.poll(async () => (await shellState(app)).wallpapers?.find((region) => region.panel === 'chat')?.dim).toBe(0);
});

// A probe's computed background (`read` 'background') or custom property inside `panel`, as #rrggbb (hexOf).
async function probeColor(page: Page, panel: string, attributes: Record<string, string>, read: string): Promise<string> {
  const color = await page.evaluate(([selector, attrs, property]) => {
    const probe = document.querySelector(selector)!.appendChild(document.createElement('div'));
    for (const [name, value] of Object.entries(attrs)) probe.setAttribute(name, value);
    const style = getComputedStyle(probe);
    const value = property === 'background' ? style.backgroundColor : style.getPropertyValue(property).trim();
    probe.remove();
    return value;
  }, [`[data-wallpaper-panel="${panel}"]`, attributes, read] as const);
  return hexOf(page, color);
}

test('faint text and project letters adapt per wallpapered panel at the dim plain text sets, toggle tracks and trusted UI keep the theme\'s colors, and Toggle Wallpapers restores them', async ({ home, launch }) => {
  const image = DAWN();
  const looks = { sidebar: { dim: 0.6, blur: 0 }, chat: { dim: 0.6, blur: 0 } };
  useWallpaper(home, image, { span: { asset: image.sha, panels: ['sidebar', 'chat'], fit: 'fill' }, spanLook: looks }, {}, { 'damocles.desktop.themes.wallpaperContrast': 'warn' });
  const { app } = await launch(HOOKS);
  await skipWithoutGpuCompositing(app);
  await pinNativeTheme(app, HOST_NEUTRAL);
  const chat = await activeChat(app);
  const shell = await shellPage(app);
  const statsFile = path.join(home.damoclesDir, 'themes', 'cache', image.sha, 'stats.json');
  await expect.poll(() => fs.existsSync(statsFile), { timeout: 60_000 }).toBe(true);
  const stats = JSON.parse(fs.readFileSync(statsFile, 'utf8')) as ImageStats;
  await expect.poll(() => regions(app)).toBe(2);
  const pages = { sidebar: shell, chat } as const;
  const selectorOf = (panel: string): string => `[data-wallpaper-panel="${panel}"]`;

  for (const contrast of ['warn', 'raiseDim'] as const) {
    writeUserSettings(home, { 'damocles.desktop.theme': 'dark', 'damocles.desktop.themes.dark': ID, 'damocles.desktop.themes.wallpaperContrast': contrast });
    for (const panel of ['sidebar', 'chat'] as const) {
      const page = pages[panel];
      const plain = await Promise.all(PANE_TEXT[panel].map((token) => cssToken(page, token)));
      const pane = (await cssToken(page, `--d-pane-${panel}`)).slice(0, 7);
      // the dim stays the one plain text sets: as given under warn, raised for plain text alone under raiseDim
      const dim = contrast === 'warn' ? 0.6 : readableDim(plain, pane, 0.6, stats);
      await expect.poll(async () => (await shellState(app)).wallpapers?.find((region) => region.panel === panel)?.dim, { timeout: 15_000, message: `${contrast} ${panel} dim` }).toBe(dim);
      // the panel's --d-faint differs from the theme's and reads at least as well as plain text over the image, at the dim plain text set
      const target = Math.min(4.5, contrastOverImage(plain, pane, dim, stats));
      await expect.poll(async () => {
        const [faint, theirs] = await Promise.all([cssToken(page, '--d-faint', selectorOf(panel)), cssToken(page, '--d-faint')]);
        if (faint === theirs) return `${panel} faint ${faint} is the theme's`;
        const reached = contrastOverImage([faint], pane, dim, stats);
        return reached >= target ? 'reads' : `${panel} faint ${faint} reads at ${reached}, below ${target}`;
      }, { message: `${contrast} ${panel}` }).toBe('reads');
    }
    // under raiseDim the project letters adapt over the bright sidebar image (under warn they already read at plain text's
    // ratio there), and a trusted region keeps the trusted palette's
    if (contrast === 'raiseDim') {
      await expect.poll(async () => (await cssToken(shell, '--d-avatar-l', selectorOf('sidebar'))) !== (await cssToken(shell, '--d-avatar-l')), { message: `${contrast} avatar` }).toBe(true);
    }
    expect(await shell.locator(selectorOf('sidebar')).evaluate((panel) => {
      const probe = panel.appendChild(document.createElement('div'));
      probe.setAttribute('data-trusted', '');
      const value = getComputedStyle(probe).getPropertyValue('--d-avatar-l').trim();
      probe.remove();
      return value;
    })).toBe(await trustedToken(shell, '--d-avatar-l'));
    // a toggle track inside a wallpapered panel paints the theme's faint fill, and a trusted region there the trusted palette's faint
    expect(await probeColor(shell, 'sidebar', { class: 'bg-(--d-faint-fill)' }, 'background')).toBe(await hexOf(shell, await cssToken(shell, '--d-faint-fill')));
    expect(await probeColor(shell, 'sidebar', { 'data-trusted': '' }, '--d-faint')).toBe(await hexOf(shell, await trustedToken(shell, '--d-faint')));
    expect(await probeColor(chat, 'chat', { 'data-trusted': '' }, '--d-faint')).toBe(await hexOf(chat, await trustedToken(chat, '--d-faint')));
  }

  await clickMenu(app, 'damocles.themes.toggleWallpapers');
  await expect.poll(() => regions(app)).toBe(0);
  for (const panel of ['sidebar', 'chat'] as const) {
    const page = pages[panel];
    await expect.poll(async () => cssToken(page, '--d-faint', selectorOf(panel)), { message: panel }).toBe(await cssToken(page, '--d-faint'));
  }
  await expect.poll(async () => cssToken(shell, '--d-avatar-l', selectorOf('sidebar'))).toBe(await cssToken(shell, '--d-avatar-l'));
});

// The computed color of `selector` in `markup` laid into the chat page's first transcript scope root.
async function transcriptColor(page: Page, markup: string, selector: string): Promise<string> {
  const color = await page.locator('[data-theme-scope~="transcript"]').first().evaluate((root, [html, target]) => {
    const holder = root.appendChild(document.createElement('div'));
    holder.innerHTML = html;
    const value = getComputedStyle(holder.querySelector(target)!).color;
    holder.remove();
    return value;
  }, [markup, selector] as const);
  return hexOf(page, color);
}

test('a literal color in the theme\'s custom CSS reads over the chat\'s wallpaper in the page only, a rule with its own background keeps it, and Toggle Wallpapers restores it', async ({ home, launch }) => {
  const image = DAWN();
  const css = { transcript: '.markdown h2 { color: #5a6a7a } .markdown h3 { background-color: #10172a; color: #5a6a7a }' };
  const heading = '<div class="markdown"><h2>Heading</h2><h3>Paired</h3></div>';
  storeBlob(home, image.bytes);
  writeTheme(home, ID, {
    schemaVersion: 1, id: ID, name: 'Walled', origin: { kind: 'created', installedAt: 1 },
    looks: { dark: { colors: COLORS, wallpapers: [{ span: { asset: image.sha, panels: ['chat'], fit: 'fill' }, spanLook: { chat: { dim: 0.2, blur: 0 } } }] } },
    assets: { [image.sha]: image.asset },
    css,
  });
  writeUserSettings(home, { 'damocles.desktop.theme': 'dark', 'damocles.desktop.themes.dark': ID });
  const { app } = await launch(HOOKS);
  await skipWithoutGpuCompositing(app);
  await pinNativeTheme(app, HOST_NEUTRAL);
  const chat = await activeChat(app);
  const statsFile = path.join(home.damoclesDir, 'themes', 'cache', image.sha, 'stats.json');
  await expect.poll(() => fs.existsSync(statsFile), { timeout: 60_000 }).toBe(true);
  const stats = JSON.parse(fs.readFileSync(statsFile, 'utf8')) as ImageStats;
  await expect.poll(() => regions(app)).toBe(1);
  await expect(chat.locator('[data-theme-scope~="transcript"]').first()).toBeAttached();
  const plain = await Promise.all(PANE_TEXT.chat.map((token) => cssToken(chat, token)));
  const pane = (await cssToken(chat, '--d-pane-chat')).slice(0, 7);
  const dim = readableDim(plain, pane, 0.2, stats);
  await expect.poll(async () => (await shellState(app)).wallpapers?.find((region) => region.panel === 'chat')?.dim, { timeout: 15_000 }).toBe(dim);
  const target = Math.min(4.5, contrastOverImage(plain, pane, dim, stats));
  await expect.poll(async () => {
    const shown = await transcriptColor(chat, heading, 'h2');
    if (shown === '#5a6a7a') return `the heading keeps the theme's ${shown}`;
    const reached = contrastOverImage([shown], pane, dim, stats);
    return reached >= target ? 'reads' : `the heading's ${shown} reads at ${reached}, below ${target}`;
  }).toBe('reads');
  expect(await transcriptColor(chat, heading, 'h3')).toBe('#5a6a7a');
  // the adapted color lives in the page alone: the stored theme keeps the theme's
  expect(readTheme(home, ID)['css']).toEqual(css);

  await clickMenu(app, 'damocles.themes.toggleWallpapers');
  await expect.poll(() => regions(app)).toBe(0);
  await expect.poll(() => transcriptColor(chat, heading, 'h2')).toBe('#5a6a7a');
});

test('forced colors and GPU compositing off show no wallpaper; reduced transparency keeps surfaces opaque', async ({ home, launch }) => {
  const image = NIGHT();
  useWallpaper(home, image, span(image.sha, 0.4), { surfaceOpacity: 0.7 });
  const noGpu = await launch({ args: ['--disable-gpu-compositing'] });
  const firstTab = await activeChat(noGpu.app);
  const firstShell = await shellPage(noGpu.app);
  expect(await noGpu.app.evaluate(({ app }) => app.getGPUFeatureStatus().gpu_compositing)).not.toMatch(/^enabled/);
  // the theme itself shows, so what follows is the wallpaper left out and not a look that failed to apply
  for (const page of [firstTab, firstShell]) await expect.poll(() => cssToken(page, '--d-bg')).toBe(COLORS.background);
  await expect.poll(async () => (await shellState(noGpu.app)).wallpapers).toBeUndefined();
  await expect(firstShell.getByTestId('wallpaper-layer')).toHaveCount(0);
  await expect.poll(() => bodyAlpha(firstTab)).toBe(1);
  await noGpu.close();

  const { app } = await launch(HOOKS);
  await skipWithoutGpuCompositing(app);
  await pinNativeTheme(app, HOST_NEUTRAL);
  const tab = await activeChat(app);
  await expect.poll(() => regions(app)).toBe(5);
  await expect.poll(() => cssToken(tab, '--d-surface-alpha')).toBe('0.7');

  await pinNativeTheme(app, { inForcedColorsMode: true });
  await expect.poll(() => regions(app)).toBe(0);
  await expect.poll(() => bodyAlpha(tab)).toBe(1);
  await pinNativeTheme(app, { inForcedColorsMode: false });
  await expect.poll(() => regions(app)).toBe(5);

  await pinNativeTheme(app, { prefersReducedTransparency: true });
  await expect.poll(() => cssToken(tab, '--d-surface-alpha')).toBe('1');
  expect(await regions(app)).toBe(5);
  await pinNativeTheme(app, { prefersReducedTransparency: false });
  await expect.poll(() => cssToken(tab, '--d-surface-alpha')).toBe('0.7');
});

test('the Show wallpapers setting and safe start each show the theme with no wallpaper, and bring it back when they end', async ({ home, launch }) => {
  const image = NIGHT();
  useWallpaper(home, image, span(image.sha, 0.4));
  const { app } = await launch(HOOKS);
  await skipWithoutGpuCompositing(app);
  await pinNativeTheme(app, HOST_NEUTRAL);
  const tab = await activeChat(app);
  const shell = await shellPage(app);
  await expect.poll(() => regions(app)).toBe(5);
  await expect.poll(() => bodyAlpha(tab)).toBe(0);

  // the setting, as Settings writes it: the look stays and its wallpaper goes
  const settings = { 'damocles.desktop.theme': 'dark', 'damocles.desktop.themes.dark': ID };
  writeUserSettings(home, { ...settings, 'damocles.desktop.themes.showWallpapers': false });
  await expect.poll(() => regions(app)).toBe(0);
  await expect(shell.getByTestId('wallpaper-layer')).toHaveCount(0);
  await expect.poll(() => bodyAlpha(tab)).toBe(1);
  for (const page of [tab, shell]) expect(await cssToken(page, '--d-bg')).toBe(COLORS.background);
  writeUserSettings(home, { ...settings, 'damocles.desktop.themes.showWallpapers': true });
  await expect.poll(() => regions(app)).toBe(5);
  await app.close();

  // safe start shows the built-in look, which has no wallpaper, until Use my theme
  const safe = await launch({ ...HOOKS, args: ['--damocles-safe-theme'] });
  await pinNativeTheme(safe.app, HOST_NEUTRAL);
  const safeTab = await activeChat(safe.app);
  const safeShell = await shellPage(safe.app);
  const banner = safeShell.getByRole('region', { name: 'Started with the Damocles theme.' });
  await expect(banner).toBeVisible();
  await expect.poll(() => cssToken(safeTab, '--d-bg')).toBe('#0b0f14');
  expect(await regions(safe.app)).toBe(0);
  await expect(safeShell.getByTestId('wallpaper-layer')).toHaveCount(0);
  expect(await bodyAlpha(safeTab)).toBe(1);
  await banner.getByRole('button', { name: 'Use my theme', exact: true }).click();
  await expect.poll(() => regions(safe.app)).toBe(5);
  await expect.poll(() => bodyAlpha(safeTab)).toBe(0);
});

test('the editor refuses an image over 8192 pixels a side or 40 megapixels before any decode, and sets a chosen one as a panel\'s wallpaper', async ({ home, launch }) => {
  writeTheme(home, ID, { schemaVersion: 1, id: ID, name: 'Walled', origin: { kind: 'created', installedAt: 1 }, looks: { dark: { colors: COLORS } } });
  writeUserSettings(home, { 'damocles.desktop.theme': 'dark', 'damocles.desktop.themes.dark': ID });
  const files = {
    wide: path.join(home.root, 'wide.png'),
    many: path.join(home.root, 'many.png'),
    good: path.join(home.root, 'dawn.png'),
  };
  fs.writeFileSync(files.wide, png(9000, 100));
  fs.writeFileSync(files.many, png(8000, 6000));
  fs.writeFileSync(files.good, DAWN().bytes);
  const { app } = await launch(HOOKS);
  const windowShows = await windowShowsWallpapers(app);
  await pinNativeTheme(app, HOST_NEUTRAL);
  await activeChat(app);
  const editor = await openThemeEditor(app, 'Walled', { tab: 'Wallpapers', width: 1280 });
  await editor.getByRole('radio', { name: 'One image per panel', exact: true }).click();
  await editor.getByRole('button', { name: 'Chat, no image', exact: true }).click();

  for (const [file, message] of [[files.wide, /at most 8192 pixels on a side/], [files.many, /at most 40/]] as const) {
    await answerOpenDialog(app, file);
    await editor.getByTestId('wallpaper-choose').click();
    await expect(editor.getByRole('alert')).toContainText(message);
    const sha = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    // refused from its header: never stored, so never handed to the theme renderer to decode
    expect(fs.existsSync(path.join(home.damoclesDir, 'themes', 'blobs', sha))).toBe(false);
    expect(fs.existsSync(path.join(home.damoclesDir, 'themes', 'cache', sha))).toBe(false);
  }

  await answerOpenDialog(app, files.good);
  await editor.getByTestId('wallpaper-choose').click();
  await expect(editor.getByRole('button', { name: 'Chat, has an image', exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(editor.getByTestId('wallpaper-readability')).toBeVisible();
  // the live preview paints the window with it before any save, where the window shows wallpapers at all
  if (windowShows) await expect.poll(() => regions(app)).toBe(1);
  else test.info().annotations.push({ type: 'partly skipped', description: 'no GPU compositing here, so the window shows no wallpaper' });
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => fs.existsSync(path.join(themeDir(home, ID), 'theme.json')) && (JSON.parse(fs.readFileSync(path.join(themeDir(home, ID), 'theme.json'), 'utf8')) as { looks: { dark: { wallpapers?: unknown[] } } }).looks.dark.wallpapers?.length).toBe(1);
});

/** What the editor's Panel look section lays past its own box sideways, where nothing between clips it, and whether the page scrolls. */
async function looksOverflow(editor: Page): Promise<string[]> {
  return editor.getByTestId('wallpaper-looks').evaluate((section) => {
    const found: string[] = [];
    const root = document.documentElement;
    if (root.scrollWidth > root.clientWidth) found.push(`page scrolls sideways (${root.scrollWidth} > ${root.clientWidth})`);
    const box = section.getBoundingClientRect();
    for (const el of section.querySelectorAll<HTMLElement>('*')) {
      const rect = el.getBoundingClientRect();
      if (rect.width <= 1 || rect.height <= 1 || (rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5)) continue;
      let clipped = false;
      for (let up = el.parentElement; up && up !== section; up = up.parentElement) if (getComputedStyle(up).overflowX !== 'visible') clipped = true;
      if (!clipped) found.push(`${el.tagName.toLowerCase()}.${[...el.classList].slice(0, 3).join('.')} spans ${Math.round(rect.left)}..${Math.round(rect.right)} in ${Math.round(box.left)}..${Math.round(box.right)}`);
    }
    return found;
  });
}

// The dock is 22rem and the window at least 900 px, so 22rem is the narrowest the rows get; a zoomed dock covers the window.
test('the Panel look rows fit the docked editor\'s 22rem without scrolling sideways at the largest text size, also at 200% zoom', async ({ home, launch }, testInfo) => {
  const image = DAWN();
  const looks = Object.fromEntries(PANELS.map((panel) => [panel, { dim: 0.4, blur: 2, ...(panel === 'chat' ? { headerDim: 0.85 } : {}) }]));
  // warn keeps the chat's dim under its header dim, so the header layer and its line stay over a bright image
  useWallpaper(home, image, { span: { asset: image.sha, panels: PANELS, fit: 'fill' }, spanLook: looks }, {}, { 'damocles.desktop.textSize': TEXT_SIZE_RANGE.max, 'damocles.desktop.themes.wallpaperContrast': 'warn' });
  const { app } = await launch(HOOKS);
  await pinNativeTheme(app, HOST_NEUTRAL);
  await activeChat(app);
  // the readability lines, the longest text a row holds, need the image's stats, which the editor takes as it opens
  const statsFile = path.join(home.damoclesDir, 'themes', 'cache', image.sha, 'stats.json');
  await expect.poll(() => fs.existsSync(statsFile), { timeout: 60_000 }).toBe(true);
  const editor = await openThemeEditor(app, 'Walled', { tab: 'Wallpapers', width: 1280 });
  const rows = editor.getByTestId('wallpaper-look-row');
  await expect(rows).toHaveCount(PANELS.length);
  await expect(editor.getByTestId('wallpaper-header-readability')).toBeVisible();
  // docked, not covering the window: the narrowest the rows get
  const dock = (await themeDockView(app))!;
  expect(dock.bounds.width).toBeLessThan(dock.content.width);
  expect(await editor.evaluate(() => window.innerWidth)).toBe(dock.bounds.width);
  const scale = await editor.evaluate(() => window.devicePixelRatio);
  for (const zoom of [1, 2]) {
    // taller at 200%, so a row shows below the editor's header; the width stays
    if (zoom === 2) await setContentSize(app, 1280, 1600);
    await app.evaluate(({ webContents }, [url, factor]) => {
      webContents.getAllWebContents().find((contents) => contents.getURL() === url)!.setZoomFactor(factor);
    }, [THEME_EDITOR_URL, zoom] as const);
    await expect.poll(() => editor.evaluate(() => window.devicePixelRatio)).toBeCloseTo(scale * zoom, 2);
    await settled(editor);
    // the chat row holds every control and line a row can show
    await editor.locator('[data-testid="wallpaper-look-row"][data-panel="chat"]').scrollIntoViewIfNeeded();
    // what the view paints, which Playwright's capture of a zoomed Electron view does not follow
    const painted = await app.evaluate(async ({ webContents }, url) => (await webContents.getAllWebContents().find((contents) => contents.getURL() === url)!.capturePage()).toPNG().toString('base64'), THEME_EDITOR_URL);
    fs.writeFileSync(testInfo.outputPath(`panel-look-zoom-${zoom}.png`), Buffer.from(painted, 'base64'));
    expect(await looksOverflow(editor), `zoom ${zoom}`).toEqual([]);
  }
});

test('Apply to all panels\' Undo outlasts a switch to another tab and back, and puts each spanned panel\'s look back', async ({ home, launch }) => {
  const image = DAWN();
  const spanLook = { chat: { dim: 0.3, blur: 2 }, editor: { dim: 0.6, blur: 4 } };
  useWallpaper(home, image, { span: { asset: image.sha, panels: ['chat', 'editor'], fit: 'fill' }, spanLook });
  const { app } = await launch(HOOKS);
  await pinNativeTheme(app, HOST_NEUTRAL);
  await activeChat(app);
  const editor = await openThemeEditor(app, 'Walled', { tab: 'Wallpapers', width: 1280 });
  const line = editor.getByTestId('wallpaper-apply-undo');
  await editor.locator('[data-testid="wallpaper-look-row"][data-panel="chat"]').getByRole('button', { name: 'Apply to all panels', exact: true }).click();
  await expect(editor.getByRole('slider', { name: 'Editor dim', exact: true })).toHaveValue('0.3');
  await expect(line).toHaveText(/^Applied the Chat look to every spanned panel\.\s+Undo$/);

  // the section unmounts while another tab shows
  await editor.getByRole('tab', { name: 'CSS', exact: true }).click();
  await expect(line).toHaveCount(0);
  await editor.getByRole('tab', { name: 'Wallpapers', exact: true }).click();
  await line.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(line).toHaveText('The spanned panels\' looks are back.');
  await expect(editor.getByRole('slider', { name: 'Editor dim', exact: true })).toHaveValue('0.6');
  await editor.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => (readTheme(home, ID) as { looks: { dark: { wallpapers: { spanLook: unknown }[] } } }).looks.dark.wallpapers[0]!.spanLook).toEqual(spanLook);
});

test('the CSS section names a region whose background color it cannot read, and its status line takes no room while it has nothing to say', async ({ home, launch }) => {
  const image = DAWN();
  useWallpaper(home, image, span(image.sha, 0.4));
  const { app } = await launch(HOOKS);
  await pinNativeTheme(app, HOST_NEUTRAL);
  await activeChat(app);
  const editor = await openThemeEditor(app, 'Walled', { tab: 'CSS', width: 1280 });
  const status = editor.getByTestId('theme-editor-css-literal-colors');
  const empty = (): Promise<boolean> => status.evaluate((element) => element.matches(':empty'));
  await expect(status).toBeAttached();
  expect(await empty()).toBe(true);

  const source = editor.getByTestId('theme-editor-css-source-transcript');
  // an inset shadow with no color paints the text's own color, which no background check can hold
  await source.fill('.card { box-shadow: inset 0 0 0 1rem } .note { color: #5a6470 }');
  await expect(editor.getByTestId('theme-editor-css-unadapted-transcript')).toHaveText(/^Transcript: a background this region's CSS paints has a color Damocles cannot read/);
  // an outset shadow paints outside the box, under none of its text
  await source.fill('.card { box-shadow: 0 0 0 2px } .note { color: #5a6470 }');
  await expect(editor.getByTestId('theme-editor-css-unadapted-transcript')).toHaveCount(0);
  expect(await empty()).toBe(true);
});
