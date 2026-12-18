import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { DEFAULT_GRID_LAYOUT } from '../../src/desktop/preload/shell-channels';
import { mainLog } from './support/app';
import { activeChat, chatById, expect, test } from './support/fixtures';
import { seedStubModel, type HermeticHome } from './support/hermetic';
import { seedStoredChat } from './support/journeys';
import { startOpenAIStub, type StubReply } from './support/openai-stub';
import { confirmDialog, readyOverlay } from './support/overlay';
import { shellState } from './support/shell';
import { chatEntry, chatRow, clickChat, clickRowAction, readyShell } from './support/shell-ui';
import { openTerminal } from './support/terminal';
import { addProject, awaitTurnEnd, chatInput, clickMenu } from './support/ui';

// Every composer part is a draft main keeps across switches, unloads and relaunches.

const TEXT = 'A draft to keep\nwith a second line';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PICKED = 'button.e2e-draft';
const OUTPUT = 'terminal output kept in a draft';
const CHECKED = { timeout: 30_000 };
// main's e2e hooks, for flushDrafts
const HOOKS = { env: { DAMOCLES_E2E_HOOKS: '1' } };

const composer = (tab: Page) => tab.getByTestId('composer');
// the composer's box whatever its placeholder, which changes while a run goes on
const box = (tab: Page) => composer(tab).getByRole('textbox');
const draftDot = (shell: Page, chatId: string) => chatRow(shell, chatId).getByTestId('chat-draft-dot');

async function pasteImage(tab: Page): Promise<void> {
  await chatInput(tab).focus();
  await chatInput(tab).evaluate((input, png) => {
    const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], 'pasted.png', { type: 'image/png' }));
    input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, PNG);
}

// The browser's element picker, as core delivers its pick to the chat page.
async function pickElement(app: ElectronApplication, panelId: string): Promise<void> {
  const element = { id: 'el-e2e-draft', selector: PICKED, tagName: 'button', attributes: { class: 'e2e-draft' }, outerHTML: '<button class="e2e-draft">Save</button>', computedStyles: {}, boundingBox: { x: 0, y: 0, width: 1, height: 1 }, elementScreenshot: PNG, consoleMessages: [], networkErrors: [] };
  await app.evaluate(({ webContents }, [id, message]) => {
    const page = webContents.getAllWebContents().find((contents) => contents.getURL().includes(`/panel/${id}`));
    if (!page) throw new Error(`no page of panel ${id}`);
    page.send('damocles:panel:message', message);
  }, [panelId, JSON.stringify({ type: 'browserElementPicked', element })] as const);
}

async function expectWholeDraft(tab: Page): Promise<void> {
  await expect(chatInput(tab)).toHaveValue(TEXT, CHECKED);
  await expect(composer(tab).getByTestId('composer-image-attachment')).toHaveCount(1);
  await expect(composer(tab).getByTestId('composer-image-attachment')).toContainText('pasted.png');
  await expect(composer(tab).getByRole('img', { name: PICKED })).toHaveCount(1);
  await expect(composer(tab).getByTestId('terminal-attachment-chip')).toHaveCount(1);
}

const draftFiles = (home: HermeticHome): string[] => {
  const dir = path.join(home.userData, 'drafts');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.json')) : [];
};

const flushDrafts = (app: ElectronApplication): Promise<void> => app.evaluate(async () => (globalThis as unknown as { __damoclesE2e: { flushDrafts(): Promise<void> } }).__damoclesE2e.flushDrafts());

test('text, a pasted image, terminal output and an element pick survive a switch, an unload and a relaunch; a send clears the draft and its dot', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(300_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    let desktop = await launch(HOOKS);
    let app = desktop.app;
    await expect(chatInput(await activeChat(app))).toBeVisible();
    await addProject(app, home.project, true);
    let shell = await readyShell(app);
    const chatId = (await shellState(app)).selected.chatId!;
    expect(chatId.startsWith('new:')).toBe(true);
    const panelId = chatId.slice('new:'.length);
    const tab = await chatById(app, chatId);

    await chatInput(tab).fill(TEXT);
    await pasteImage(tab);
    await pickElement(app, panelId);
    const terminals = await openTerminal(app);
    const terminalId = (await terminals.evaluate(() => window.damoclesShell!.terminal.getState())).activeId!;
    await terminals.evaluate(([id, text]) => window.damoclesShell!.terminal.addToChat({ id, source: 'selection', commandId: null, text, omittedLines: 0 }), [terminalId, OUTPUT] as const);
    await expectWholeDraft(tab);
    // a new chat with a draft is titled by its first line
    await expect(draftDot(shell, chatId)).toBeVisible(CHECKED);
    await expect(chatRow(shell, chatId)).toContainText('A draft to keep');

    // New Chat opens a fresh chat beside one holding a draft; the unselected empty chat then parks, page and core panel
    await clickMenu(app, 'damocles.newChat');
    await expect.poll(async () => (await shellState(app)).selected.chatId).not.toBe(chatId);
    await expect.poll(() => mainLog(home), CHECKED).toContain(`[chats] unloading chat ${panelId} parked`);
    await expect(draftDot(shell, chatId)).toBeVisible();
    await clickChat(shell, chatId);
    await expectWholeDraft(await chatById(app, chatId));

    await desktop.close();
    desktop = await launch(HOOKS);
    app = desktop.app;
    shell = await readyShell(app);
    await expect(draftDot(shell, chatId)).toBeVisible(CHECKED);
    await clickChat(shell, chatId);
    const again = await chatById(app, chatId);
    await expectWholeDraft(again);

    stub.replies.push({ chunks: ['Kept.'] });
    await chatInput(again).press('Enter');
    await expect(again.getByText('Kept.', { exact: true })).toBeVisible(CHECKED);
    await awaitTurnEnd(again);
    await expect(chatInput(again)).toHaveValue('');
    const sent = (await shellState(app)).selected.chatId!;
    expect(sent.startsWith('new:')).toBe(false);
    await expect(draftDot(shell, sent)).toHaveCount(0);
    await flushDrafts(app);
    await expect.poll(() => draftFiles(home)).toEqual([]);
  } finally {
    await stub.close();
  }
});

// An unload closes a stored chat's core panel with the attachments it held; the panel its reselect restores takes them back from
// the draft rather than replacing them with its own empty set.
test('terminal output attached to a stored chat is in its composer after retention unloads the chat and it is selected again', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(240_000);
  // Chats is never cut to a row on a small screen, where the list scrolls a row away from the pointer
  fs.writeFileSync(path.join(home.userData, 'window-layout.json'), JSON.stringify({
    version: 2,
    sidebar: { sidebarVisible: true, sidebarWidth: 264, sections: { projects: { collapsed: false, size: 180 }, chats: { collapsed: false }, files: { collapsed: true, size: 230 }, scm: { collapsed: true, size: 300 }, graph: { collapsed: true, size: 190 } }, grid: DEFAULT_GRID_LAYOUT },
  }));
  const [first, ...others] = Array.from({ length: 5 }, (_, index) => seedStoredChat(home, home.project, { title: `stored ${index + 1}`, at: new Date(Date.now() - index * 60_000) })) as [string, ...string[]];
  const { app } = await launch(HOOKS);
  await expect(chatInput(await activeChat(app))).toBeVisible();
  await addProject(app, home.project, true);
  const shell = await readyShell(app);
  await clickChat(shell, first);
  await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(first);
  const tab = await chatById(app, first);
  await expect(chatInput(tab)).toBeVisible(CHECKED);
  const terminals = await openTerminal(app);
  const terminalId = (await terminals.evaluate(() => window.damoclesShell!.terminal.getState())).activeId!;
  await terminals.evaluate(([id, text]) => window.damoclesShell!.terminal.addToChat({ id, source: 'selection', commandId: null, text, omittedLines: 0 }), [terminalId, OUTPUT] as const);
  await expect(composer(tab).getByTestId('terminal-attachment-chip')).toHaveCount(1, CHECKED);
  // the row the pointer rests on hides its dot behind its actions
  await expect(draftDot(shell, first)).toHaveCount(1, CHECKED);

  // the selected chat and three idle ones stay loaded, so four more selections unload the first
  for (const id of others) {
    await clickChat(shell, id);
    await expect.poll(async () => (await shellState(app)).selected.chatId).toBe(id);
  }
  await expect.poll(async () => (await chatEntry(app, first))?.loaded, CHECKED).toBe(false);
  await expect(draftDot(shell, first)).toHaveCount(1);

  await clickChat(shell, first);
  const again = await chatById(app, first);
  await expect(composer(again).getByTestId('terminal-attachment-chip')).toHaveCount(1, CHECKED);
  await flushDrafts(app);
  expect(draftFiles(home)).toHaveLength(1);
});

test('closing a new chat that holds a draft asks first; Cancel keeps everything, Discard drops the chat and its draft', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(180_000);
  const { app } = await launch(HOOKS);
  await expect(chatInput(await activeChat(app))).toBeVisible();
  await addProject(app, home.project, true);
  const shell = await readyShell(app);
  const chatId = (await shellState(app)).selected.chatId!;
  const tab = await chatById(app, chatId);
  await chatInput(tab).fill('Do not lose me');
  await expect(draftDot(shell, chatId)).toBeVisible(CHECKED);

  const overlay = await readyOverlay(app);
  await clickRowAction(shell, chatId, 'delete');
  await expect(confirmDialog(overlay)).toContainText('Discard the draft in Do not lose me?');
  await confirmDialog(overlay).getByRole('button', { name: 'Cancel' }).click();
  await expect(chatRow(shell, chatId)).toBeVisible();
  await expect(chatInput(await chatById(app, chatId))).toHaveValue('Do not lose me');
  await flushDrafts(app);
  expect(draftFiles(home)).toHaveLength(1);

  await clickRowAction(shell, chatId, 'delete');
  await confirmDialog(overlay).getByRole('button', { name: 'Discard' }).click();
  await expect(chatRow(shell, chatId)).toHaveCount(0);
  await flushDrafts(app);
  await expect.poll(() => draftFiles(home)).toEqual([]);
});

test('a message queued during a run is in the composer after a quit and a relaunch', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(240_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    let desktop = await launch(HOOKS);
    let app = desktop.app;
    await expect(chatInput(await activeChat(app))).toBeVisible();
    await addProject(app, home.project, true);
    const tab = await activeChat(app);
    let release: () => void = () => undefined;
    const held: StubReply = { chunks: ['Working on it.', ' Done.'], holds: [{ before: 1, until: new Promise<void>((resolve) => { release = resolve; }) }] };
    stub.replies.push(held);
    await chatInput(tab).fill('Start a long run.');
    await chatInput(tab).press('Enter');
    await expect(tab.getByText('Working on it.', { exact: false })).toBeVisible(CHECKED);
    await box(tab).fill('Queued while it ran');
    await box(tab).press('Enter');
    await expect(box(tab)).toHaveValue('');
    await expect.poll(() => stub.requests.length).toBeGreaterThan(0);
    await desktop.close();
    release();

    desktop = await launch(HOOKS);
    app = desktop.app;
    await expect(box(await activeChat(app))).toHaveValue('Queued while it ran', CHECKED);
  } finally {
    await stub.close();
  }
});
