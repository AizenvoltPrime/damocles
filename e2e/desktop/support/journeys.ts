import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { expect, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import { DAMOCLES_TAG_ENTRY } from '../../../src/core/pi-session/session-store/constants';
import { piSessionDir } from '../../../src/core/pi-session/session-store/session-dir';
import { TEXT_SIZE_RANGE } from '../../../src/shared/themes/style';
import type { ToolId } from '../../../src/desktop/preload/shell-channels';
import { moreTools, openTool, toolPane, toolTab } from './dock';
import { writeUserSettings, type HermeticHome } from './hermetic';
import { STUB_MODEL_ID } from './openai-stub';
import { menuItem, overlayMenu, readyOverlay } from './overlay';
import { settled } from './screenshots';
import { PORTABLE_CONTENT_SIZE, setContentSize } from './settings';
import { onMainWindow, shellPage, shellState } from './shell';
import { clickMenu } from './ui';

// What the ports of the design journeys (journey-*.spec.ts) share: their window sizes and chat pane widths, stored chats written
// as pi writes them, a folder on a volume this computer lacks, and a pointer drag along a tab strip.

export interface JourneyViewport {
  readonly name: string;
  // the window's content width in DIP; 'minimum' is the narrowest window main allows
  readonly width: number | 'minimum';
  readonly height: number;
  // damocles.desktop.textSize in px
  readonly textSize: number;
}

// The design's 390 px runs map to the narrowest window at the largest text size, since no window is narrower than 900 DIP.
export const JOURNEY_VIEWPORTS: readonly JourneyViewport[] = [
  { name: '1280 px', width: PORTABLE_CONTENT_SIZE.width, height: PORTABLE_CONTENT_SIZE.height, textSize: TEXT_SIZE_RANGE.default },
  { name: 'the narrowest window at the largest text size', width: 'minimum', height: PORTABLE_CONTENT_SIZE.height, textSize: TEXT_SIZE_RANGE.max },
];

/** Before a launch: the viewport's text size in user settings, which every page takes from its first paint. */
export function seedViewport(home: HermeticHome, viewport: JourneyViewport): void {
  writeUserSettings(home, { 'damocles.desktop.textSize': viewport.textSize });
}

/** After a launch: the window's content at the viewport's size, once every page lays out at it. */
export async function fitViewport(app: ElectronApplication, viewport: JourneyViewport): Promise<void> {
  // main finds the window by the URL its webContents committed, which comes after Playwright's page event: the preload's API
  // exists only once the shell page committed
  await (await shellPage(app)).waitForFunction(() => window.damoclesShell !== undefined);
  const width = viewport.width === 'minimum' ? await onMainWindow(app, (win) => win.getMinimumSize()[0]!) : viewport.width;
  await setContentSize(app, width, viewport.height);
}

/** A run of a design journey whose widths are chat-pane widths: the chat pane alone at `pane` CSS px, or a JOURNEY_VIEWPORTS window. */
export type PaneJourneyRun = { readonly name: string; readonly pane: number } | { readonly name: string; readonly viewport: JourneyViewport };

export const PANE_JOURNEY_RUNS: readonly PaneJourneyRun[] = [
  ...[480, 1280].map((pane) => ({ name: `the chat pane at ${pane} px`, pane })),
  ...JOURNEY_VIEWPORTS.map((viewport) => ({ name: viewport.name, viewport })),
];

/** Before a launch: a viewport run's text size. */
export function seedPaneRun(home: HermeticHome, run: PaneJourneyRun): void {
  if ('viewport' in run) seedViewport(home, run.viewport);
}

/** After a launch: the run's window, or the chat pane alone at its width, with the sidebar and the editor hidden. */
export async function fitPaneRun(app: ElectronApplication, run: PaneJourneyRun): Promise<void> {
  if ('viewport' in run) {
    await fitViewport(app, run.viewport);
    return;
  }
  const shell = await shellPage(app);
  await shell.waitForFunction(() => window.damoclesShell !== undefined);
  // a chat shown after the toggles shows its own saved layout instead (docs/invariants.md "Each chat keeps its own pane layout")
  await expect.poll(async () => (await shellState(app)).selected.chatId).toBeDefined();
  const layout = async () => (await shellState(app)).layout;
  if ((await layout()).sidebarVisible) await clickMenu(app, 'damocles.toggleSidebar');
  if ((await layout()).grid.visible.editor) await clickMenu(app, 'damocles.toggleEditor');
  await expect.poll(async () => [(await layout()).sidebarVisible, (await layout()).grid.visible.editor]).toEqual([false, false]);
  await fitChatPane(app, run.pane, PORTABLE_CONTENT_SIZE.height);
}

/** Sizes the window so the chat pane is `width` CSS px beside whatever else the window shows, below main's minimum width too. */
export async function fitChatPane(app: ElectronApplication, width: number, height: number): Promise<void> {
  const shell = await shellPage(app);
  // main's MIN_WINDOW_WIDTH (900 DIP) is wider than the design's narrowest chat pane
  await onMainWindow(app, (win) => win.setMinimumSize(1, win.getMinimumSize()[1]!));
  const pane = shell.getByTestId('grid-pane-chat');
  const paneWidth = async (): Promise<number> => (await pane.boundingBox())?.width ?? 0;
  let content = width;
  // a sidebar clamped to the window can take another width at each window width
  for (let tries = 0; tries < 3; tries++) {
    await setContentSize(app, content, height);
    await settled(shell);
    const off = width - await paneWidth();
    if (Math.abs(off) < 1) break;
    content = Math.round(content + off);
  }
  await expect.poll(async () => Math.abs(await paneWidth() - width)).toBeLessThan(1);
}

/**
 * Opens `tool`'s pane as a user reaches it: by its tab, or through More tools when the strip has no room for the tab, as at
 * the narrowest window with the largest text.
 */
export async function reachTool(app: ElectronApplication, shell: Page, tool: ToolId): Promise<Locator> {
  // the strip measures which tabs fit once the sidebar laid out
  await settled(shell);
  if (await toolTab(shell, tool).isVisible()) return openTool(shell, tool);
  const overlay = await readyOverlay(app);
  await moreTools(shell).click();
  await expect(overlayMenu(overlay)).toBeVisible();
  await menuItem(overlay, tool).click();
  await expect(overlayMenu(overlay)).toHaveCount(0);
  const pane = toolPane(shell, tool);
  await expect(pane).toBeVisible();
  return pane;
}

export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Noon of the day before today, local time: the chat list's Yesterday whatever the hour the test runs at. */
export function yesterdayNoon(): Date {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12);
}

export interface StoredChat {
  // the first prompt, which titles the chat in the list
  readonly title: string;
  readonly at: Date;
  readonly tag?: string;
}

export interface StoredChatFile {
  readonly id: string;
  // the file's name in its folder's session dir
  readonly name: string;
  readonly text: string;
}

const STORED_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };

/** A pi session file of one exchange in `folder`, the prompt and the stub model's echo at `chat.at`, tagged when `chat.tag` says. */
export function storedChatFile(folder: string, chat: StoredChat): StoredChatFile {
  const id = randomUUID();
  const at = chat.at.toISOString();
  const ms = chat.at.getTime();
  const entries: unknown[] = [
    { type: 'session', version: 3, id, timestamp: at, cwd: folder },
    { type: 'message', id: 'u1', parentId: null, timestamp: at, message: { role: 'user', content: [{ type: 'text', text: chat.title }], timestamp: ms } },
    // pi reads an assistant message's usage when the conversation goes on
    { type: 'message', id: 'a1', parentId: 'u1', timestamp: at, message: { role: 'assistant', content: [{ type: 'text', text: `Echo: ${chat.title}` }], api: 'openai-completions', provider: 'openai', model: STUB_MODEL_ID, usage: STORED_USAGE, stopReason: 'stop', timestamp: ms } },
    ...(chat.tag !== undefined ? [{ type: 'custom', id: 't1', parentId: 'a1', timestamp: at, customType: DAMOCLES_TAG_ENTRY, data: { tag: chat.tag } }] : []),
  ];
  return { id, name: `${at.replace(/[:.]/g, '-')}_${id}.jsonl`, text: entries.map((entry) => `${JSON.stringify(entry)}\n`).join('') };
}

/** Writes the chat into this computer's session store for `folder` while no app runs; resolves its session id. */
export function seedStoredChat(home: HermeticHome, folder: string, chat: StoredChat): string {
  const file = storedChatFile(folder, chat);
  const dir = piSessionDir(folder, home.agentDir);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, file.name), file.text);
  return file.id;
}

/**
 * A folder on a volume this computer does not have, which main's presence check finds unavailable rather than missing: a drive
 * letter in no use on Windows, else a removable volume's conventional mount point that nothing is mounted at.
 */
export function folderOnAbsentVolume(name: string): string {
  if (process.platform === 'win32') {
    const letter = [...'ZYXWVUTSRQPONMLKJIH'].find((each) => !fs.existsSync(`${each}:\\`));
    if (letter === undefined) throw new Error('every drive letter from H to Z is in use');
    return `${letter}:\\${name}`;
  }
  const volume = `damocles-e2e-${randomUUID().slice(0, 8)}`;
  return process.platform === 'darwin' ? `/Volumes/${volume}/${name}` : `/media/${volume}/${volume}/${name}`;
}

/**
 * Drags `item`, pressed at `grab` of its width, along a horizontal strip with the primary button and drops it on the start or
 * end quarter of `target`: past the drag threshold first, then in small steps, so every pointermove lands; `beforeDrop` runs
 * while the pointer rests there (the starred strip's hold to group). The pointer must be the test's alone, so callers hold the
 * `foreground` fixture.
 */
export async function dragAlongStrip(shell: Page, item: Locator, target: Locator, side: 'start' | 'end', options: { readonly grab?: number; readonly beforeDrop?: () => Promise<void> } = {}): Promise<void> {
  await item.scrollIntoViewIfNeeded();
  await settled(shell);
  await expect(item).toBeInViewport({ ratio: 1 });
  await expect(target).toBeInViewport();
  const from = await item.boundingBox();
  const to = await target.boundingBox();
  if (!from || !to) throw new Error('the dragged item or its target is not shown');
  const y = from.y + from.height / 2;
  const startX = from.x + from.width * (options.grab ?? 0.5);
  const endX = side === 'start' ? to.x + to.width * 0.25 : to.x + to.width * 0.75;
  await shell.mouse.move(startX, y);
  await shell.mouse.down();
  await shell.mouse.move(startX + Math.sign(endX - startX) * 8, y, { steps: 4 });
  await expect(item).toHaveAttribute('data-dragging', 'true');
  await shell.mouse.move(endX, y, { steps: 12 });
  await options.beforeDrop?.();
  await shell.mouse.up();
  await expect(item).not.toHaveAttribute('data-dragging', 'true');
}
