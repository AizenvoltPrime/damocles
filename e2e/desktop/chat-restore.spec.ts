import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { logBeforeQuit, mainLog } from './support/app';
import { activeChat, chatById, expect, test } from './support/fixtures';
import { seedStubModel, type HermeticHome } from './support/hermetic';
import { startOpenAIStub } from './support/openai-stub';
import { answerConfirm } from './support/overlay';
import { shellState } from './support/shell';
import { chatRow, clickChat, clickRowAction, clickSectionAction, listChats, projectRow, readyShell } from './support/shell-ui';
import { addProject, answerDialogs, answerOpenDialog, chatInput, clickMenu, hostMessages, postFromWebview, recordHostMessages, sendAndAwaitEcho, TRUST_PROMPT } from './support/ui';

// AD8 keeps the selected chat and three idle ones, so four stored chats are all still loaded at quit.
const SAVED_CHATS = 4;

function savedSessionIds(home: HermeticHome): string[] {
  const file = path.join(home.userData, 'panels.json');
  if (!fs.existsSync(file)) return [];
  const { chats } = JSON.parse(fs.readFileSync(file, 'utf8')) as { chats: { state: { sessionId?: string } | null }[] };
  return chats.flatMap((chat) => (chat.state?.sessionId !== undefined ? [chat.state.sessionId] : [])).sort();
}

// A page that closes between listing and reading it is no chat.
async function chatPage(app: ElectronApplication, sessionId: string): Promise<Page | undefined> {
  for (const page of app.windows().filter((p) => !p.isClosed() && p.url().includes('/panel/'))) {
    const saved = await page.evaluate(() => (window.damoclesBridge?.getState() as { sessionId?: string } | null | undefined)?.sessionId).catch(() => undefined);
    if (saved === sessionId) return page;
  }
  return undefined;
}

async function replayed(page: Page | undefined, text: string): Promise<boolean> {
  if (!page) return false;
  return (await page.getByText(text, { exact: true }).count().catch(() => 0)) > 0;
}

test('AD8: a relaunch keeps every saved idle chat loaded and saved, and lists each restoring chat under its session, never as a new chat', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(240_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    let desktop = await launch();
    let app = desktop.app;
    await expect(chatInput(await activeChat(app))).toBeVisible();
    // Adding the project selects a new chat in it, which takes the first prompt.
    await addProject(app, home.project, true);
    await expect.poll(async () => (await shellState(app)).projects.some((p) => p.fsPath === home.project)).toBe(true);
    const shell = await readyShell(app);
    const projectKey = (await shellState(app)).projects.find((p) => p.fsPath === home.project)!.key;

    const ids: string[] = [];
    for (let i = 1; i <= SAVED_CHATS; i++) {
      if (i > 1) {
        const before = (await shellState(app)).selected.chatId;
        await clickSectionAction(shell, 'new-chat');
        await expect.poll(async () => {
          const id = (await shellState(app)).selected.chatId;
          return id !== before && id?.startsWith('new:');
        }).toBe(true);
      }
      await expect.poll(async () => (await shellState(app)).selected.chatId?.startsWith('new:')).toBe(true);
      const page = await activeChat(app);
      await expect(chatInput(page)).toBeVisible();
      await sendAndAwaitEcho(page, `saved ${i}`);
      await expect.poll(async () => (await shellState(app)).selected.chatId?.startsWith('new:')).toBe(false);
      ids.push((await shellState(app)).selected.chatId!);
    }
    const sorted = [...ids].sort();
    await expect.poll(async () => (await listChats(app, projectKey)).chats.filter((chat) => chat.loaded).map((chat) => chat.id).sort()).toEqual(sorted);
    await expect.poll(() => savedSessionIds(home)).toEqual(sorted);

    await desktop.close();
    expect(savedSessionIds(home)).toEqual(sorted);
    const logBefore = mainLog(home).length;

    desktop = await launch();
    app = desktop.app;
    // Sampled from the first moment the shell answers until every chat has replayed its conversation or one was unloaded.
    const phantoms = new Set<string>();
    const sample = async (): Promise<void> => {
      const [list, state] = await Promise.all([listChats(app, projectKey), shellState(app)]);
      for (const chat of list.chats) if (chat.id.startsWith('new:')) phantoms.add(`listed ${chat.id}`);
      if (state.selected.chatId?.startsWith('new:')) phantoms.add(`selected ${state.selected.chatId}`);
    };
    const unloaded = (): boolean => mainLog(home).slice(logBefore).includes('[chats] unloading chat');
    await expect.poll(async () => {
      await sample();
      const restored = await Promise.all(ids.map(async (id, i) => replayed(await chatPage(app, id), `Echo: saved ${i + 1}`)));
      return restored.every(Boolean) || unloaded();
    }, { timeout: 90_000 }).toBe(true);
    await sample();

    expect.soft((await listChats(app, projectKey)).chats.filter((chat) => chat.loaded).map((chat) => chat.id).sort(), 'every saved chat is still loaded').toEqual(sorted);
    expect.soft(savedSessionIds(home), 'panels.json still holds every saved chat').toEqual(sorted);
    expect.soft([...phantoms], 'no restoring chat shows as a new chat').toEqual([]);
    expect((await shellState(app)).selected).toEqual({ projectKey, chatId: ids.at(-1) });
    await desktop.close();
    expect.soft(logBeforeQuit(home).slice(logBefore), 'no saved chat is unloaded at launch').not.toContain('[chats] unloading chat');
  } finally {
    await stub.close();
  }
});

// Sends a prompt in the selected chat, a new one from the New button unless the selected chat is new already, and returns the
// chat's session id once its first write gave it one.
async function storedChat(app: ElectronApplication, shell: Page, prompt: string): Promise<string> {
  const before = (await shellState(app)).selected.chatId;
  if (!before?.startsWith('new:')) {
    await clickSectionAction(shell, 'new-chat');
    await expect.poll(async () => {
      const id = (await shellState(app)).selected.chatId;
      return id !== before && id?.startsWith('new:');
    }).toBe(true);
  }
  const page = await activeChat(app);
  await expect(chatInput(page)).toBeVisible();
  await sendAndAwaitEcho(page, prompt);
  await expect.poll(async () => (await shellState(app)).selected.chatId?.startsWith('new:')).toBe(false);
  return (await shellState(app)).selected.chatId!;
}

test('after a relaunch, selecting a project shows the chat last viewed in it', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(240_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const other = path.join(path.dirname(home.project), 'other');
    fs.mkdirSync(other, { recursive: true });
    let desktop = await launch();
    let app = desktop.app;
    await expect(chatInput(await activeChat(app))).toBeVisible();
    await addProject(app, home.project, true);
    let shell = await readyShell(app);
    const p = (await shellState(app)).selected.projectKey!;
    // B before A, so the top of P's Chats list (stored chats newest first) is A, never the chat last viewed
    const b = await storedChat(app, shell, 'chat b');
    const a = await storedChat(app, shell, 'chat a');
    await clickChat(shell, b);
    await expect.poll(async () => (await shellState(app)).selected).toEqual({ projectKey: p, chatId: b });
    await addProject(app, other, true);
    const q = (await shellState(app)).selected.projectKey!;
    const qChat = await storedChat(app, shell, 'chat q');
    await expect.poll(async () => (await listChats(app, p)).chats[0]?.id).toBe(a);
    await desktop.close();

    desktop = await launch();
    app = desktop.app;
    shell = await readyShell(app);
    await expect.poll(async () => (await shellState(app)).selected).toEqual({ projectKey: q, chatId: qChat });
    await projectRow(shell, p).click();
    await expect.poll(async () => (await shellState(app)).selected).toEqual({ projectKey: p, chatId: b });
    await expect((await activeChat(app)).getByText('Echo: chat b', { exact: true })).toBeVisible();
  } finally {
    await stub.close();
  }
});

test('a saved new chat holding its first prompt gets it back in its composer after a relaunch, and the prompt survives the chat\'s unload and a second relaunch (rule 6)', async ({ home, launch }) => {
  test.setTimeout(180_000);
  let desktop = await launch();
  let app = desktop.app;
  await expect(chatInput(await activeChat(app))).toBeVisible();
  await addProject(app, home.project, true);
  const projectKey = (await shellState(app)).selected.projectKey!;
  await desktop.close();
  const heldPanel = 'held-beside-the-selection';
  const held = 'A first prompt held beside the selection';
  const file = path.join(home.userData, 'panels.json');
  const panels = JSON.parse(fs.readFileSync(file, 'utf8')) as { chats: unknown[] };
  fs.writeFileSync(file, JSON.stringify({ ...panels, chats: [...panels.chats, { panelId: heldPanel, state: { workspaceFolderKey: projectKey }, pages: [], heldPrompt: [{ type: 'text', text: held }] }] }));

  desktop = await launch();
  app = desktop.app;
  let shell = await readyShell(app);
  let selected: string | undefined;
  await expect.poll(async () => (selected = (await shellState(app)).selected.chatId)).toBeDefined();
  expect(selected).not.toBe(`new:${heldPanel}`);
  await clickChat(shell, `new:${heldPanel}`);
  await expect(chatInput(await chatById(app, `new:${heldPanel}`))).toHaveValue(held, { timeout: 30_000 });
  // its stored draft now keeps the prompt: an unselected empty chat unloads, parked, and comes back with it
  await clickChat(shell, selected!);
  await expect.poll(() => mainLog(home), { timeout: 30_000 }).toContain(`[chats] unloading chat ${heldPanel} parked`);
  await clickChat(shell, `new:${heldPanel}`);
  await expect(chatInput(await chatById(app, `new:${heldPanel}`))).toHaveValue(held, { timeout: 30_000 });
  await desktop.close();

  desktop = await launch();
  app = desktop.app;
  shell = await readyShell(app);
  await clickChat(shell, `new:${heldPanel}`);
  await expect(chatInput(await chatById(app, `new:${heldPanel}`))).toHaveValue(held, { timeout: 30_000 });
});

test('deleting the chat being viewed selects the top of its project\'s Chats list, never a new chat', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(180_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const { app } = await launch();
    await expect(chatInput(await activeChat(app))).toBeVisible();
    await addProject(app, home.project, true);
    const shell = await readyShell(app);
    const p = (await shellState(app)).selected.projectKey!;
    // A before B, so B tops P's Chats list (stored chats newest first) while A is the chat viewed
    const a = await storedChat(app, shell, 'chat a');
    const b = await storedChat(app, shell, 'chat b');
    await clickChat(shell, a);
    await expect.poll(async () => (await shellState(app)).selected).toEqual({ projectKey: p, chatId: a });
    await expect.poll(async () => (await listChats(app, p)).chats[0]?.id).toBe(b);
    await clickRowAction(shell, a, 'delete');
    await answerConfirm(app, true);
    await expect(chatRow(shell, a)).toHaveCount(0);
    await expect.poll(async () => (await shellState(app)).selected).toEqual({ projectKey: p, chatId: b });
    await expect((await activeChat(app)).getByText('Echo: chat b', { exact: true })).toBeVisible();
  } finally {
    await stub.close();
  }
});

test('a loaded chat moved to another project leaves the first one\'s memory, so selecting the first shows the top of its list', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(180_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const other = path.join(path.dirname(home.project), 'other');
    fs.mkdirSync(other, { recursive: true });
    const { app } = await launch();
    await expect(chatInput(await activeChat(app))).toBeVisible();
    await addProject(app, home.project, true);
    const shell = await readyShell(app);
    const p = (await shellState(app)).selected.projectKey!;
    const a = await storedChat(app, shell, 'chat a');
    await addProject(app, other, true);
    const q = (await shellState(app)).selected.projectKey!;
    await projectRow(shell, p).click();
    await expect.poll(async () => (await shellState(app)).selected).toEqual({ projectKey: p, chatId: a });
    // a new chat in P becomes P's last viewed chat, then moves to Q as the settings view's working folder picker moves it
    await clickSectionAction(shell, 'new-chat');
    let moved: string | undefined;
    await expect.poll(async () => {
      moved = (await shellState(app)).selected.chatId;
      return moved !== a && moved?.startsWith('new:');
    }).toBe(true);
    const page = await activeChat(app);
    await expect(chatInput(page)).toBeVisible();
    await postFromWebview(page, { type: 'setPanelWorkspaceFolder', folderKey: q });
    await expect.poll(async () => (await shellState(app)).selected).toEqual({ projectKey: q, chatId: moved });
    await projectRow(shell, p).click();
    await expect.poll(async () => (await shellState(app)).selected).toEqual({ projectKey: p, chatId: a });
    await expect((await activeChat(app)).getByText('Echo: chat a', { exact: true })).toBeVisible();
  } finally {
    await stub.close();
  }
});

// A rename that Windows holds up (an indexer or antivirus has the file open) is what writeJsonConfig retries for; here every
// panels.json, trusted-folders.json or mcp.json write lands a second late, longer than a quit takes.
const SLOW_RENAME_MS = 1_000;

test('a quit right after a reply waits for the chat\'s saved state, so the next launch reopens the conversation', async ({ home, launch }) => {
  test.setTimeout(120_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    let desktop = await launch();
    const chat = await activeChat(desktop.app);
    await expect(chatInput(chat)).toBeVisible();
    await desktop.app.evaluate((_electron, delay) => {
      // Main's bundled code reads through original-fs (scripts/esbuild-original-fs.ts).
      const fs = (process.getBuiltinModule('original-fs') as typeof import('node:fs')).promises;
      const rename = fs.rename.bind(fs);
      fs.rename = async (from, to) => {
        if (String(to).endsWith('panels.json')) await new Promise((resolve) => setTimeout(resolve, delay));
        return rename(from, to);
      };
    }, SLOW_RENAME_MS);
    await recordHostMessages(chat);
    await chatInput(chat).fill('keep me');
    await chatInput(chat).press('Enter');
    await chat.waitForFunction(() => ((window as unknown as { __e2eHost?: Array<{ type?: string }> }).__e2eHost ?? []).some((m) => m.type === 'done'));
    await desktop.close();

    desktop = await launch();
    await expect((await activeChat(desktop.app)).getByText('Echo: keep me', { exact: true })).toBeVisible();
  } finally {
    await stub.close();
  }
});

test('a quit during a slowed trust write waits for it, so the next launch still trusts the folder', async ({ home, launch }) => {
  test.setTimeout(120_000);
  let desktop = await launch();
  await expect(chatInput(await activeChat(desktop.app))).toBeVisible();
  await desktop.app.evaluate((_electron, delay) => {
    // Main's bundled code reads through original-fs (scripts/esbuild-original-fs.ts).
    const fs = (process.getBuiltinModule('original-fs') as typeof import('node:fs')).promises;
    const rename = fs.rename.bind(fs);
    const held = globalThis as { __e2eSlowedRenames?: number };
    fs.rename = async (from, to) => {
      if (String(to).endsWith('trusted-folders.json')) {
        held.__e2eSlowedRenames = (held.__e2eSlowedRenames ?? 0) + 1;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      return rename(from, to);
    };
  }, SLOW_RENAME_MS);
  await answerOpenDialog(desktop.app, home.project);
  await answerDialogs(desktop.app, { [TRUST_PROMPT]: 'Trust Folder' });
  await clickMenu(desktop.app, 'damocles.addProject');
  // The grant's write is in flight, and memory trusts the folder only once it lands.
  await expect.poll(() => desktop.app.evaluate(() => (globalThis as { __e2eSlowedRenames?: number }).__e2eSlowedRenames ?? 0)).toBe(1);
  await desktop.close();

  desktop = await launch();
  const project = (await shellState(desktop.app)).projects.find((candidate) => candidate.fsPath === home.project);
  expect(project?.trusted).toBe(true);
});

type CoreRenameHooks = typeof globalThis & { __damoclesE2e: { slowCoreRenames(basename: string, delayMs: number): Promise<void>; slowedCoreRenames(basename: string): Promise<number> } };

test('a quit during a slowed mcp.json write waits for it, so the next launch still has the server', async ({ home, launch }) => {
  test.setTimeout(120_000);
  let desktop = await launch({ env: { DAMOCLES_E2E_HOOKS: '1' } });
  const chat = await activeChat(desktop.app);
  await expect(chatInput(chat)).toBeVisible();
  // core writes mcp.json, so the rename is slowed in core's process
  await desktop.app.evaluate((_electron, delay) => (globalThis as CoreRenameHooks).__damoclesE2e.slowCoreRenames('mcp.json', delay), SLOW_RENAME_MS);
  await postFromWebview(chat, { type: 'mcpAddServer', requestId: 'e2e-quit', serverName: 'e2e-quit', config: { command: 'e2e-quit-server' } });
  await expect.poll(() => desktop.app.evaluate(() => (globalThis as CoreRenameHooks).__damoclesE2e.slowedCoreRenames('mcp.json'))).toBe(1);
  await desktop.close();
  const mcpFile = path.join(home.damoclesDir, 'mcp.json');
  expect(fs.existsSync(mcpFile), 'the quit left mcp.json written').toBe(true);

  desktop = await launch();
  const relaunched = await activeChat(desktop.app);
  await expect(chatInput(relaunched)).toBeVisible();
  await recordHostMessages(relaunched);
  await postFromWebview(relaunched, { type: 'requestMcpStatus' });
  await expect.poll(async () => {
    const latest = (await hostMessages(relaunched, 'mcpServerStatus')).at(-1) as { servers?: { name: string }[] } | undefined;
    return (latest?.servers ?? []).map((server) => server.name);
  }).toContain('e2e-quit');
  expect(JSON.parse(fs.readFileSync(mcpFile, 'utf8'))).toEqual({ mcpServers: { 'e2e-quit': { command: 'e2e-quit-server' } } });
});
