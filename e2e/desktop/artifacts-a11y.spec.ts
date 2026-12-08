import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { actionPage, artifactPage, artifactTabs, chatWithSession, clickedCall, inArtifactPage, pastAllowProtection, send, settledCall, tabStatus } from './support/artifacts';
import { expectNoAxeViolations } from './support/axe';
import { chatById, expect, nextChat, test } from './support/fixtures';
import { seedStubModel, writeUserSettings } from './support/hermetic';
import { call, startOpenAIStub } from './support/openai-stub';
import { readyOverlay } from './support/overlay';
import { settled } from './support/screenshots';
import { setContentSize } from './support/settings';
import { overlayPage, shellPage, shellState } from './support/shell';
import { answerSaveDialog, awaitCheckedTurnEnd, chatInput, postFromWebview } from './support/ui';

// Every artifact state the other artifact specs reach, scanned with axe where they do not, and each state's animations under
// damocles.desktop.reduceMotion with prefers-reduced-motion emulated: each one runs at once, once, and ends.

test.describe.configure({ timeout: 600_000 });

const TITLE = 'Issue board';
const NAME = 'issue-board';
const MCP_SERVER = path.join(import.meta.dirname, 'support', 'mcp-stdio-server.cjs');
// A page that reads the e2e server's read-only tool as it opens and runs the call the test queues on its next click.
const PAGE = actionPage(TITLE).replace('</script>', 'Promise.resolve().then(() => damocles.tools.call("mcp__e2e__e2e_search", { query: "auth" })).catch(() => undefined);\n</script>');

interface Motion {
  readonly type: string;
  readonly name: string;
  readonly target: string;
  readonly seconds: number;
  readonly iterations: string;
  readonly delay: string;
}

/** Records every animation's start and end on `page`, with the timing its element computes at the start. */
async function recordMotion(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { __motion?: unknown[] };
    if (w.__motion) return;
    w.__motion = [];
    const seconds = (value: string): number => Math.max(...value.split(',').map((part) => (part.trim().endsWith('ms') ? parseFloat(part) / 1000 : parseFloat(part))));
    for (const type of ['animationstart', 'animationend'] as const) {
      document.addEventListener(type, (event) => {
        const target = event.target as HTMLElement;
        const style = getComputedStyle(target, event.pseudoElement || null);
        w.__motion!.push({
          type,
          name: event.animationName,
          target: target.closest('[data-testid]')?.getAttribute('data-testid') ?? target.tagName,
          seconds: seconds(style.animationDuration),
          iterations: style.animationIterationCount,
          delay: style.animationDelay,
        });
      }, true);
    }
  });
}

let observed = 0;
// Every state is scanned before the test fails, so one run names every violation.
const violations: string[] = [];

async function scan(page: Page, selector: string): Promise<void> {
  try {
    await expectNoAxeViolations(page, selector);
  } catch (error) {
    violations.push(`${selector}: ${(error as Error).message}`);
  }
}

/** Every animation the pages started since the last call ran at once, once, with no delay, and ended. */
async function expectMotionEnded(pages: readonly Page[]): Promise<void> {
  for (const page of pages) {
    await settled(page);
    const motion = await page.evaluate(() => ((window as unknown as { __motion?: unknown[] }).__motion ?? []).splice(0)) as Motion[];
    const starts = motion.filter((each) => each.type === 'animationstart');
    observed += starts.length;
    for (const each of starts) {
      expect(each.seconds, `${each.name} on ${each.target}`).toBeLessThanOrEqual(0.001);
      expect(each.iterations.split(',').map((part) => part.trim()), `${each.name} on ${each.target}`).toEqual(each.iterations.split(',').map(() => '1'));
      expect(each.delay.split(',').every((part) => parseFloat(part) === 0), `${each.name} on ${each.target}`).toBe(true);
    }
    const ended = (each: Motion): string => `${each.name} ${each.target}`;
    expect(motion.filter((each) => each.type === 'animationend').map(ended).sort()).toEqual(starts.map(ended).sort());
  }
}

async function reduced(app: ElectronApplication, chat: Page): Promise<Page[]> {
  const pages = [await shellPage(app), await overlayPage(app), chat];
  for (const page of pages) {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(page.locator('html')).toHaveAttribute('data-reduced-motion', '');
    await recordMotion(page);
  }
  return pages;
}

test('every artifact state passes axe, and under reduced motion each of its animations ends at once', async ({ home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    writeUserSettings(home, { 'damocles.desktop.reduceMotion': true });
    fs.mkdirSync(home.damoclesDir, { recursive: true });
    fs.writeFileSync(path.join(home.damoclesDir, 'mcp.json'), JSON.stringify({ mcpServers: { e2e: { command: process.execPath, args: [MCP_SERVER] } } }, null, 2));
    const { app } = await launch();
    const { tab, folder } = await chatWithSession(app, home);
    await setContentSize(app, 1600, 1000);
    const shell = await shellPage(app);
    const overlay = await readyOverlay(app);
    let pages = await reduced(app, tab);
    const chatId = path.basename(folder);

    // The first write: the chat's card and check notice, and the tab's tool approval bar.
    stub.replies.push(call('write', { path: path.join(folder, NAME, 'index.html'), content: PAGE }), { chunks: ['Made the board.'] });
    await send(tab, 'Show the open issues as a board');
    await expect(tab.getByText('Made the board.', { exact: true })).toBeVisible({ timeout: 90_000 });
    await awaitCheckedTurnEnd(tab);
    const toolAsk = shell.getByRole('alertdialog', { name: 'This page wants to use the MCP tool e2e_search (e2e).', exact: true });
    await expect(toolAsk).toBeVisible({ timeout: 60_000 });
    await scan(shell, '[data-testid="artifact-tab"]');
    await expectMotionEnded(pages);
    await pastAllowProtection();
    await toolAsk.getByRole('button', { name: 'Allow', exact: true }).click();
    await expect(toolAsk).toBeHidden();
    await expect(tab.getByTestId('artifact-access-note')).toBeVisible();
    for (const selector of ['[data-testid="artifact-card"]', '[data-testid="artifact-check"]', '[data-testid="artifact-access-note"]']) await scan(tab, selector);
    await scan(shell, '[data-testid="artifact-tab"]');
    await expectMotionEnded(pages);

    // The history popover, More, and the export dialog.
    await shell.getByRole('button', { name: /^v\d+, version history$/ }).click();
    await expect(overlay.getByRole('dialog', { name: 'Version history', exact: true })).toBeVisible();
    await scan(overlay, '[data-testid="artifact-history"]');
    await expectMotionEnded(pages);
    await overlay.keyboard.press('Escape');
    await shell.getByRole('group', { name: 'Artifact toolbar' }).getByRole('button', { name: 'More actions', exact: true }).click();
    await expect(overlay.getByRole('menuitem', { name: 'Copy path', exact: true })).toBeVisible();
    await scan(overlay, '[role="menu"]');
    await expectMotionEnded(pages);
    await overlay.keyboard.press('Escape');
    await expect(overlay.getByRole('menuitem', { name: 'Copy path', exact: true })).toBeHidden();
    await shell.getByRole('group', { name: 'Artifact toolbar' }).getByRole('button', { name: 'Export', exact: true }).click();
    const exportDialog = overlay.getByRole('dialog', { name: `Export ${TITLE}`, exact: true });
    await expect(exportDialog).toBeVisible();
    await scan(overlay, '[data-testid="artifact-export"]');
    await expectMotionEnded(pages);
    const file = path.join(home.root, `${NAME}.damocles-artifact`);
    await answerSaveDialog(app, file);
    await exportDialog.getByRole('button', { name: 'Export bundle…', exact: true }).click();
    await expect.poll(() => fs.existsSync(file), { timeout: 60_000 }).toBe(true);

    // The model's approval bar.
    await clickedCall(app, TITLE, 'model', 'damocles.model.complete({ prompt: "Summarize" })');
    const modelAsk = shell.getByRole('alertdialog', { name: 'This page wants to ask the model.', exact: true });
    await expect(modelAsk).toBeVisible({ timeout: 30_000 });
    await scan(shell, '[data-testid="artifact-tab"]');
    await expectMotionEnded(pages);
    await modelAsk.getByRole('button', { name: 'Deny', exact: true }).click();
    expect(await settledCall(app, TITLE, 'model')).toEqual({ error: 'The user denied the model call.' });

    // A later error's bar, closed and with its console open.
    await inArtifactPage<string>(app, TITLE, 'setTimeout(() => { throw new Error("board-late"); }); console.error("board-logged-late"); "thrown"');
    await expect(shell.getByTestId('artifact-errors')).toBeVisible({ timeout: 30_000 });
    await scan(shell, '[data-testid="artifact-tab"]');
    await expectMotionEnded(pages);
    await shell.getByRole('button', { name: 'Show console', exact: true }).click();
    await expect(shell.getByRole('region', { name: 'Console', exact: true })).toBeVisible();
    await scan(shell, '[data-testid="artifact-tab"]');
    await expectMotionEnded(pages);
    await shell.getByRole('button', { name: 'Dismiss errors', exact: true }).click();

    // The @ picker and the attached chip.
    await chatInput(tab).fill('@iss');
    await expect(tab.getByRole('option', { name: new RegExp(`^${TITLE} `) })).toBeVisible();
    await scan(tab, '[role="listbox"]');
    await expectMotionEnded(pages);
    await tab.getByRole('option', { name: new RegExp(`^${TITLE} `) }).click();
    await expect(tab.getByTestId('artifact-attachment-chip')).toBeVisible();
    await scan(tab, '[data-testid="artifact-attachment-chip"]');
    await expectMotionEnded(pages);
    await tab.getByTestId('artifact-attachment-remove').click();

    // The gallery panel and the gallery tab.
    await tab.getByTestId('chat-header-artifacts').click();
    await expect(tab.getByTestId('artifact-gallery-panel')).toBeVisible();
    await scan(tab, '[data-testid="artifact-gallery-panel"]');
    await expectMotionEnded(pages);
    await tab.getByLabel('Search artifacts', { exact: true }).fill('zzz');
    await expect(tab.getByTestId('artifact-gallery-no-results')).toBeVisible();
    await scan(tab, '[data-testid="artifact-gallery-panel"]');
    await expectMotionEnded(pages);
    await tab.getByLabel('Search artifacts', { exact: true }).fill('');
    await tab.getByRole('button', { name: 'Open in editor tab', exact: true }).click();
    const grid = shell.getByTestId('artifact-gallery');
    await expect(grid.getByRole('button', { name: `More for ${TITLE}`, exact: true })).toBeVisible({ timeout: 30_000 });
    await scan(shell, '[data-testid="artifact-gallery"]');
    await expectMotionEnded(pages);
    await grid.getByRole('button', { name: `More for ${TITLE}`, exact: true }).click();
    await overlay.getByRole('menuitem', { name: 'Delete…', exact: true }).click();
    const confirm = overlay.getByRole('alertdialog', { name: `Delete ${TITLE}?` });
    await expect(confirm).toBeVisible();
    await scan(overlay, '[role="alertdialog"]');
    await expectMotionEnded(pages);
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(confirm).toBeHidden();

    // The import summary of the exported bundle, in a second chat, listing the tool to approve again.
    const projectKey = (await shellState(app)).selected.projectKey!;
    const opened = nextChat(app, [tab]);
    await shell.evaluate((key) => window.damoclesShell!.newChat(key), projectKey);
    await send(await opened, 'Start planning');
    let targetId: string | undefined;
    await expect.poll(async () => {
      targetId = (await shellState(app)).selected.chatId;
      return targetId !== undefined && !targetId.startsWith('new:') && targetId !== chatId;
    }, { timeout: 60_000 }).toBe(true);
    const target = await chatById(app, targetId!);
    await awaitCheckedTurnEnd(target);
    pages = await reduced(app, target);
    await app.evaluate(({ dialog }, pick) => {
      dialog.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [pick] })) as typeof dialog.showOpenDialog;
    }, file);
    await target.getByTestId('chat-header-artifacts').click();
    await target.getByRole('button', { name: 'Import', exact: true }).click();
    const summary = overlay.getByRole('dialog', { name: 'Import artifact', exact: true });
    await expect(summary).toBeVisible({ timeout: 60_000 });
    await expect(summary.getByTestId('bundle-import-tools')).toBeVisible();
    await scan(overlay, '[role="dialog"]');
    await expectMotionEnded(pages);
    await summary.getByRole('button', { name: 'Cancel', exact: true }).click();

    // An imported copy's notice and badge, then the removed card once its folder goes.
    expect(await shell.evaluate((id) => window.damoclesShell!.selectChat(id), chatId)).toEqual({ ok: true });
    const own = JSON.parse(fs.readFileSync(path.join(folder, NAME, 'meta.json'), 'utf8')) as Record<string, unknown>;
    const importedName = 'release-dashboard-0a1b2c3d';
    const imported = path.join(folder, importedName);
    fs.mkdirSync(imported, { recursive: true });
    fs.writeFileSync(path.join(imported, 'index.html'), artifactPage('Release dashboard'));
    fs.writeFileSync(path.join(imported, 'meta.json'), JSON.stringify({ ...own, title: 'Release dashboard', grants: [], imported: { at: new Date().toISOString(), file: 'release-dashboard.damocles-artifact', originalTitle: 'Release dashboard' } }, null, 2));
    pages = await reduced(app, tab);
    await postFromWebview(tab, { type: 'openArtifactTab', artifactId: `${chatId}.${importedName}` });
    await expect(shell.getByTestId('artifact-imported-notice')).toBeVisible({ timeout: 30_000 });
    await scan(shell, '[data-testid="artifact-tab"]');
    await expectMotionEnded(pages);
    fs.rmSync(imported, { recursive: true, force: true });
    await expect(tabStatus(shell)).toHaveAttribute('data-status', 'removed', { timeout: 30_000 });
    await scan(shell, '[data-testid="artifact-tab"]');
    await expectMotionEnded(pages);
    await expect(artifactTabs(shell)).not.toHaveCount(0);

    // The check saw animations to judge.
    expect(observed).toBeGreaterThan(0);
    expect(violations).toEqual([]);
  } finally {
    await stub.close();
  }
});
