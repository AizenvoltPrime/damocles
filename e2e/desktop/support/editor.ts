import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import type { EditorOpenRequest, EditorOpenResult, ShellEditorState, ShellEditorTab } from '../../../src/desktop/preload/shell-channels';
import { mainLog } from './app';
import type { HermeticHome } from './hermetic';
import { overlayPage, PRIMARY, pressKeys, SHELL_URL, shellPage } from './shell';
import { clickMenu } from './ui';

export const editorPane = (shell: Page): Locator => shell.getByTestId('editor-pane');
export const editorTab = (shell: Page, title: string): Locator => shell.locator('[data-testid="editor-tab"]', { hasText: title });
export const codeEditor = (shell: Page): Locator => shell.getByTestId('code-editor');
export const diffEditor = (shell: Page): Locator => shell.getByTestId('diff-editor');
export const conflictBar = (shell: Page): Locator => shell.getByTestId('conflict-bar');
export const filesTree = (shell: Page): Locator => shell.getByTestId('files-tree');
export const filesRow = (shell: Page, treePath: string): Locator => shell.locator(`[data-testid="files-row"][data-tree-path="${treePath}"]`);
/** The path of Files' current row, which the tree names in aria-activedescendant; null while it names none. */
export const currentFilesRow = (shell: Page): Promise<string | null> =>
  filesTree(shell).evaluate((tree) => document.getElementById(tree.getAttribute('aria-activedescendant') ?? '')?.dataset['treePath'] ?? null);

/** Waits until the Files tree holds keyboard focus with the row of `treePath` current. */
export async function filesRowFocused(shell: Page, treePath: string): Promise<void> {
  await expect(filesTree(shell)).toBeFocused();
  await expect.poll(() => currentFilesRow(shell)).toBe(treePath);
}

/** Home, then Down to the row of `treePath` or the last row; the row it stops on. */
async function walkFilesTo(shell: Page, treePath: string): Promise<string | null> {
  await shell.keyboard.press('Home');
  let before: string | null = null;
  let current = await currentFilesRow(shell);
  while (current !== treePath && current !== before) {
    before = current;
    await shell.keyboard.press('ArrowDown');
    current = await currentFilesRow(shell);
  }
  return current;
}

/** Focuses the Files tree and makes the row of `treePath` current as a keyboard user does, once Files lists it. */
export async function focusFilesRow(shell: Page, treePath: string): Promise<void> {
  await filesTree(shell).focus();
  await expect.poll(() => walkFilesTo(shell, treePath)).toBe(treePath);
}

export const quickPick = (overlay: Page): Locator => overlay.getByTestId('quick-pick');

let watchProbeRuns = 0;

// What a launch's quit logs last; the main log after it is the running launch's.
const WILL_QUIT = '[shutdown] will-quit';

// Whether the running launch logged the Files watch of `folder` live after it last started one, by the folder's path as given
// or its realpath, in any case on Windows.
function filesWatchLogged(home: HermeticHome, folder: string): boolean {
  const log = mainLog(home);
  const fold = (text: string): string => (process.platform === 'win32' ? text.toLowerCase() : text);
  const forms = [folder, fs.realpathSync.native(folder)].map(fold);
  const names = (line: string, before: string, after: string): boolean => forms.some((form) => fold(line).endsWith(`${fold(before)}${form}${fold(after)}`));
  const lines = log.slice(log.lastIndexOf(WILL_QUIT) + 1).split(/\r?\n/).map((line) => line.trimEnd());
  let started = -1;
  lines.forEach((line, index) => {
    if (names(line, '[files] watching ', '')) started = index;
  });
  return started >= 0 && lines.slice(started + 1).some((line) => names(line, '[files] the watch of ', ' is live'));
}

/**
 * Waits for main to log that the Files watch of `folder`, the root of a Files tree, is live, so it reports every change from
 * then on; then writes a fresh file there until Files lists one and deletes them, so the watch has reached the shell too.
 */
export async function untilWatchLive(shell: Page, home: HermeticHome, folder: string): Promise<void> {
  await expect.poll(() => filesWatchLogged(home, folder), { timeout: 60_000 }).toBe(true);
  const prefix = `watch-probe-${process.pid}-${++watchProbeRuns}-`;
  const probes = shell.locator(`[data-testid="files-row"][data-tree-path^="${prefix}"]`);
  const written: string[] = [];
  await expect.poll(async () => {
    const file = path.join(folder, `${prefix}${written.length}.txt`);
    fs.writeFileSync(file, 'x');
    written.push(file);
    return probes.count();
  }, { timeout: 60_000, intervals: [1_000] }).toBeGreaterThan(0);
  for (const file of written) fs.rmSync(file);
  await expect(probes).toHaveCount(0);
}

type CoreWatchHooks = typeof globalThis & {
  __damoclesE2e: { watchCoreProbe(folder: string): Promise<readonly string[]>; stopCoreWatchProbe(folder: string): Promise<void> };
};

/**
 * Writes a fresh file in `folder` until Damocles Core's recursive watch of it reports one, then deletes them and stops the
 * watch: core's watch of that root reported a later file, so it has handled every change before it. Needs DAMOCLES_E2E_HOOKS=1.
 */
export async function untilCoreWatchLive(app: ElectronApplication, folder: string): Promise<void> {
  // Shares core's watch where core already watches this root; else its own subscription scans the folder, which must open no file either.
  const prefix = `core-watch-probe-${process.pid}-${++watchProbeRuns}-`;
  const reported = (): Promise<readonly string[]> => app.evaluate((_electron, f) => (globalThis as CoreWatchHooks).__damoclesE2e.watchCoreProbe(f), folder);
  const written: string[] = [];
  try {
    await reported();
    await expect.poll(async () => {
      const file = path.join(folder, `${prefix}${written.length}.txt`);
      fs.writeFileSync(file, 'x');
      written.push(file);
      return (await reported()).some((created) => path.basename(created).startsWith(prefix));
    }, { timeout: 60_000, intervals: [1_000] }).toBe(true);
  } finally {
    for (const file of written) fs.rmSync(file, { force: true });
    await app.evaluate((_electron, f) => (globalThis as CoreWatchHooks).__damoclesE2e.stopCoreWatchProbe(f), folder);
  }
}

/** Main's editor tabs and active tab, read through the shell's own preload. */
export async function editorState(app: ElectronApplication): Promise<ShellEditorState> {
  const shell = await shellPage(app);
  return shell.evaluate(() => window.damoclesShell!.getEditorState());
}

export async function activeTab(app: ElectronApplication): Promise<ShellEditorTab | undefined> {
  const state = await editorState(app);
  return state.tabs.find((tab) => tab.id === state.activeTabId);
}

/** A user open from the shell (a Files click does the same), answered with main's result. */
export async function openInEditor(app: ElectronApplication, request: EditorOpenRequest): Promise<EditorOpenResult> {
  const shell = await shellPage(app);
  return shell.evaluate((r) => window.damoclesShell!.openEditor(r), request);
}

/** Waits until the shared Monaco editor shows the active tab, whose text holds `text`. */
export async function editorShows(shell: Page, text: string): Promise<void> {
  await expect(codeEditor(shell)).toHaveAttribute('data-monaco-ready', 'true');
  await expect(codeEditor(shell).locator('.view-line', { hasText: text }).first()).toBeVisible();
}

/**
 * Follows the first link in the editor's text as a user does: the modifier held, the pointer on the link, a click. Monaco
 * draws the line again once the modifier is held over a link, which replaces the link's node, so the click goes to the
 * active link's node, never to the node the pointer first met.
 */
export async function followEditorLink(shell: Page): Promise<void> {
  const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
  const editor = shell.locator('.monaco-editor');
  await shell.keyboard.down(modifier);
  await editor.locator('.detected-link, .detected-link-active').first().hover();
  await editor.locator('.detected-link-active').click();
  await shell.keyboard.up(modifier);
}

/** The text of the active editor's model, read through Monaco's own view of the buffer. */
export async function bufferText(shell: Page): Promise<string> {
  return codeEditor(shell).locator('.view-lines').evaluate((lines) => [...lines.querySelectorAll('.view-line')]
    .sort((a, b) => parseFloat((a as HTMLElement).style.top) - parseFloat((b as HTMLElement).style.top))
    .map((line) => (line.textContent ?? '').replace(/\u00a0/g, ' '))
    .join('\n'));
}

/** Opens Quick Open with its accelerator from `fromUrl`'s page, types `query` and returns the overlay page. */
export async function quickOpen(app: ElectronApplication, query: string, fromUrl = '/shell/'): Promise<Page> {
  const overlay = await overlayPage(app);
  // A closing Quick Open plays its exit before main hides the overlay; the next one opens after it.
  await expect(quickPick(overlay)).toHaveCount(0);
  await pressKeys(app, fromUrl, 'P', [PRIMARY]);
  await expect(quickPick(overlay)).toBeVisible();
  await overlay.getByTestId('quick-pick-input').fill(query);
  return overlay;
}

/** Selects all and pastes `text`; pasted text skips Monaco's auto-closing and auto-indent, which would alter typed JSON. */
export async function replaceText(editor: Locator, text: string): Promise<void> {
  await editor.locator('.lines-content > .view-lines').click();
  await editor.page().keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
  await editor.locator('.native-edit-context, textarea.inputarea').first().evaluate((input, pasted) => {
    const data = new DataTransfer();
    data.setData('text/plain', pasted);
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, text);
}

/** Saves the active editor with Ctrl+S (Cmd+S), as a user does while the editor has focus. */
export async function saveWithKeyboard(app: ElectronApplication): Promise<void> {
  await pressKeys(app, '/shell/', 'S', [PRIMARY]);
}

// Monaco's cursorTop and cursorBottom: Ctrl+Home and Ctrl+End, and on macOS Cmd+Up and Cmd+Down, where Ctrl+Home/End are unbound.
export const DOCUMENT_START = process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home';
export const DOCUMENT_END = process.platform === 'darwin' ? 'Meta+ArrowDown' : 'Control+End';

export async function toggleTerminal(app: ElectronApplication): Promise<void> {
  await clickMenu(app, 'damocles.toggleTerminal');
}

/** The file's bytes as the editor saved them: a BOM, CRLF and no lone LF are what the encoding round trip keeps. */
export function lineEndings(bytes: Buffer): { bom: boolean; crlf: number; loneLf: number } {
  const text = bytes.toString('latin1');
  return {
    bom: bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
    crlf: (text.match(/\r\n/g) ?? []).length,
    loneLf: (text.match(/(?<!\r)\n/g) ?? []).length,
  };
}

type Rgb = readonly [number, number, number];

/**
 * The active tab's top device-pixel row as the window paints it, from two columns left of the tab to two right of it, with
 * what the accent and border tokens resolve to and where the tab's box lies in device px.
 */
export async function activeTabTopRow(app: ElectronApplication): Promise<{ row: Rgb[]; start: number; left: number; right: number; accent: Rgb; border: Rgb }> {
  const shell = await shellPage(app);
  const png = await app.evaluate(async ({ webContents }, url) => (await webContents.getAllWebContents().find((contents) => contents.getURL() === url)!.capturePage()).toDataURL(), SHELL_URL);
  return shell.evaluate(async (data) => {
    const image = new Image();
    image.src = data;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    const scale = image.width / window.innerWidth;
    const box = document.querySelector<HTMLElement>('[data-editor-tab][aria-selected="true"]')!.getBoundingClientRect();
    const start = Math.floor(box.left * scale) - 2;
    const end = Math.ceil(box.right * scale) + 2;
    const pixels = context.getImageData(start, Math.floor(box.top * scale), end - start, 1).data;
    const row: Array<[number, number, number]> = [];
    for (let i = 0; i < pixels.length; i += 4) row.push([pixels[i]!, pixels[i + 1]!, pixels[i + 2]!]);
    const colour = (token: string): [number, number, number] => {
      const probe = document.createElement('div');
      probe.style.color = `var(${token})`;
      document.body.append(probe);
      const [r, g, b] = getComputedStyle(probe).color.match(/[0-9]+/g)!.map(Number);
      probe.remove();
      return [r!, g!, b!];
    };
    return { row, start, left: box.left * scale, right: box.right * scale, accent: colour('--d-accent'), border: colour('--d-border') };
  }, png);
}
