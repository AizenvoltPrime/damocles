import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { mainLog } from './support/app';
import { ARTIFACT_SCHEME, actionCallsRefilled, actionPage, artifactTabs, callOutcome, chatWithSession, clickArtifactPage, clickedCall, inArtifactPage, paneWidth, pastAllowProtection, queueCall, send, settledCall, tabStatus } from './support/artifacts';
import { activeTab, codeEditor, editorShows } from './support/editor';
import { expect, test } from './support/fixtures';
import { seedStubModel, type HermeticHome } from './support/hermetic';
import { agentRequests, call, startOpenAIStub, type OpenAIStub, type RecordedRequest, type StubReply } from './support/openai-stub';
import { menuItem, overlayMenu, readyOverlay } from './support/overlay';
import { setContentSize } from './support/settings';
import { SHELL_URL, shellPage } from './support/shell';
import { answerSaveDialog, awaitCheckedTurnEnd, chatInput, postFromWebview, saveDialogDefaults } from './support/ui';

// A page's chat.send, openFile and model.complete, its downloads and its navigator.clipboard writes each need a click or key
// press main saw in the page. A model call asks the user once per artifact in a bar over the dimmed page, in every mode, and
// bills the host chat; an imported page's send only fills the composer.

test.describe.configure({ timeout: 300_000 });

const TITLE = 'Release dashboard';
const NAME = 'release-dashboard';
const IMPORTED = 'Imported chart';
// The pane widths the bars are checked at: the design's base breakpoint and its xl layout.
const WIDTHS = [390, 1280] as const;
const STEER_PREFIX = '[STEERING INSTRUCTION';
// The first line of the system prompt core gives a page's model call.
const PAGE_CALL = 'You answer one request from an HTML page the user opened in Damocles.';
const NO_GESTURE = 'This call needs a click or key press in the page first.';
const BUSY = 'A model call of this page is still running.';
const DENIED = 'The user denied the model call.';
const REFUSED = 'The chat refused the call.';
const ASK = 'This page wants to ask the model.';

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const bodyOf = (request: RecordedRequest): string => JSON.stringify(request.body);
const isPageCall = (request: RecordedRequest): boolean => bodyOf(request).includes(PAGE_CALL);
const pageCalls = (stub: OpenAIStub): RecordedRequest[] => agentRequests(stub).filter(isPageCall);
const chatTurns = (stub: OpenAIStub): RecordedRequest[] => agentRequests(stub).filter((request) => !isPageCall(request));

function lastUserText(request: RecordedRequest): string {
  const messages = (request.body as { messages?: { role: string; content: unknown }[] }).messages ?? [];
  const user = [...messages].reverse().find((message) => message.role === 'user');
  return typeof user?.content === 'string' ? user.content : Array.isArray(user?.content) ? (user.content as { text?: string }[]).map((part) => part.text ?? '').join('') : '';
}

/** The stub model at a price, so the chat's spend can pass a budget. */
function seedPricedStubModel(home: HermeticHome, baseUrl: string): void {
  seedStubModel(home, baseUrl);
  const file = path.join(home.agentDir, 'models.json');
  const models = JSON.parse(fs.readFileSync(file, 'utf8')) as { providers: { openai: { models: { cost: Record<string, number> }[] } } };
  models.providers.openai.models[0]!.cost = { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 };
  fs.writeFileSync(file, JSON.stringify(models, null, 2));
}

/** The lines the usage ledger holds for page model calls. */
function modelLines(home: HermeticHome): number {
  const file = path.join(home.damoclesDir, 'usage', 'subcalls.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.includes('"purpose":"artifact-model"')).length : 0;
}

const grantsOf = (dir: string): unknown => (JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) as { grants?: unknown }).grants;

const viewShown = (app: ElectronApplication): Promise<boolean> => app.evaluate(({ BrowserWindow, WebContentsView }, [scheme, shellUrl]) => BrowserWindow.getAllWindows()
  .find((win) => win.webContents.getURL().startsWith(shellUrl))!.contentView.children
  .some((child) => child instanceof WebContentsView && child.getVisible() && child.webContents.getURL().startsWith(scheme)), [ARTIFACT_SCHEME, SHELL_URL] as const);

/** Has the agent write the action page and its download, and waits for the tab to show it. */
async function writePage(app: ElectronApplication, stub: OpenAIStub, tab: Page, folder: string): Promise<string> {
  const dir = path.join(folder, NAME);
  stub.replies.push(
    call('write', { path: path.join(dir, 'index.html'), content: actionPage(TITLE) }),
    call('write', { path: path.join(dir, 'assets', 'data.json'), content: '{"rows":3}' }),
    { chunks: ['Made the dashboard.'] },
  );
  await send(tab, 'Show the release as a dashboard');
  await expect(tab.getByText('Made the dashboard.', { exact: true })).toBeVisible({ timeout: 90_000 });
  await awaitCheckedTurnEnd(tab);
  const shell = await shellPage(app);
  await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
  await expect.poll(() => inArtifactPage<string>(app, TITLE, 'document.getElementById("heading")?.textContent ?? ""')).toBe(TITLE);
  return dir;
}

test('send to chat and open file need a click; a model call asks once in a bar that waits in YOLO, answers whole, bills once per call, runs one at a time, ends with its tab, and stops at the budget', async ({ home, launch }) => {
  const stub = await startOpenAIStub();
  const pageReplies: StubReply[] = [];
  stub.route = (request) => (isPageCall(request) ? pageReplies.shift() ?? { chunks: ['No reply was queued.'] } : undefined);
  try {
    seedPricedStubModel(home, stub.baseUrl);
    const { app } = await launch();
    const { tab, folder } = await chatWithSession(app, home);
    await setContentSize(app, 1900, 1000);
    const dir = await writePage(app, stub, tab, folder);
    const shell = await shellPage(app);
    const artifactId = `${path.basename(folder)}.${NAME}`;

    // Send to chat: refused without a click; after one, the text is the chat's own user message under core's first line.
    expect(await inArtifactPage<string>(app, TITLE, 'damocles.chat.send("Unasked").then(() => "sent", (error) => error.message)')).toBe(NO_GESTURE);
    const turns = chatTurns(stub).length;
    stub.replies.push({ chunks: ['Added the chart.'] });
    await clickedCall(app, TITLE, 'send', 'damocles.chat.send("Add a burndown chart")');
    expect(await settledCall(app, TITLE, 'send')).toEqual({ value: null });
    await expect(tab.getByText('Added the chart.', { exact: true })).toBeVisible({ timeout: 60_000 });
    await awaitCheckedTurnEnd(tab);
    expect(chatTurns(stub).length).toBe(turns + 1);
    const prompt = lastUserText(chatTurns(stub).at(-1)!);
    expect(prompt.startsWith(`From the artifact "${TITLE}" (`)).toBe(true);
    expect(prompt).toContain('Add a burndown chart');
    expect(prompt.startsWith(STEER_PREFIX)).toBe(false);
    expect(bodyOf(chatTurns(stub).at(-1)!)).not.toContain('Unasked');

    // Open file: a project file at its line after a click; a path outside the project and a network path are refused.
    fs.mkdirSync(path.join(home.project, 'src'), { recursive: true });
    fs.writeFileSync(path.join(home.project, 'src', 'x.ts'), Array.from({ length: 80 }, (_, at) => `export const line${at + 1} = ${at + 1};\n`).join(''));
    fs.writeFileSync(path.join(path.dirname(home.project), 'outside.ts'), 'export const outside = 1;\n');
    await clickedCall(app, TITLE, 'open', 'damocles.openFile("src/x.ts", 42)');
    expect(await settledCall(app, TITLE, 'open')).toEqual({ value: null });
    await expect.poll(async () => (await activeTab(app))?.title).toBe('x.ts');
    await editorShows(shell, 'export const line42 = 42;');
    await expect.poll(() => codeEditor(shell).evaluate((editor) => editor.querySelector('.line-numbers.active-line-number')?.textContent ?? '')).toBe('42');
    await artifactTabs(shell).click();
    await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
    await clickedCall(app, TITLE, 'outside', 'damocles.openFile("../outside.ts", 1)');
    expect(await settledCall(app, TITLE, 'outside')).toEqual({ error: REFUSED });
    await actionCallsRefilled();
    await clickedCall(app, TITLE, 'network', 'damocles.openFile("//server/share/x.ts", 1)');
    expect(await settledCall(app, TITLE, 'network')).toEqual({ error: REFUSED });
    expect((await activeTab(app))?.kind).toBe('artifact');

    // In YOLO a model call still asks, at a 390 px pane: the bar's focus starts on Deny, the page is hidden behind its last
    // frame, and the bar waits for the user.
    await tab.getByTestId('composer-yolo').click();
    await expect(tab.getByTestId('composer-yolo')).toHaveAttribute('aria-pressed', 'true');
    await paneWidth(shell, tabStatus(shell), WIDTHS[0]);
    const bar = shell.getByRole('alertdialog', { name: ASK, exact: true });
    const deny = bar.getByRole('button', { name: 'Deny', exact: true });
    const allow = bar.getByRole('button', { name: 'Allow', exact: true });
    const ledger = modelLines(home);
    await clickedCall(app, TITLE, 'denied', 'damocles.model.complete({ prompt: "Summarize the release" })');
    await expect(bar).toBeVisible({ timeout: 30_000 });
    await expect(deny).toBeFocused();
    await expect(allow).toBeVisible();
    await expect(shell.getByTestId('artifact-last-frame')).toBeVisible();
    expect(await viewShown(app)).toBe(false);
    await pause(3_000);
    await expect(bar).toBeVisible();
    expect(await callOutcome(app, TITLE, 'denied')).toBe('pending');
    // A click that reaches the hidden page grants nothing.
    await queueCall(app, TITLE, 'hidden', 'damocles.chat.send("While asked")');
    await clickArtifactPage(app, TITLE);
    await pause(1_000);
    expect([null, { error: NO_GESTURE }]).toContainEqual(await callOutcome(app, TITLE, 'hidden'));
    await deny.click();
    expect(await settledCall(app, TITLE, 'denied')).toEqual({ error: DENIED });
    await expect(bar).toBeHidden();
    await expect(tab.getByText(`Denied model calls for ${TITLE} · from the artifact tab`, { exact: true })).toBeVisible();
    expect(grantsOf(dir)).toEqual([]);
    expect(pageCalls(stub)).toHaveLength(0);
    expect(modelLines(home)).toBe(ledger);

    // At xl the next call asks again; Allow returns the reply whole, writes the grant, bills one ledger line and notes the chat.
    await paneWidth(shell, tabStatus(shell), WIDTHS[1]);
    const reply = Array.from({ length: 40 }, (_, at) => `Line ${at + 1} of the summary. `);
    pageReplies.push({ chunks: reply });
    await clickedCall(app, TITLE, 'allowed', 'damocles.model.complete({ prompt: "Summarize the release", system: "Answer in plain text.", maxTokens: 100000 })');
    await expect(bar).toBeVisible({ timeout: 30_000 });
    await expect(deny).toBeFocused();
    await pastAllowProtection();
    await allow.click();
    expect(await settledCall(app, TITLE, 'allowed')).toEqual({ value: reply.join('') });
    await expect(bar).toBeHidden();
    await expect.poll(() => viewShown(app)).toBe(true);
    await expect.poll(() => modelLines(home)).toBe(ledger + 1);
    await expect(tab.getByText(`Allowed model calls for ${TITLE} · from the artifact tab`, { exact: true })).toBeVisible();
    expect(grantsOf(dir)).toEqual([{ kind: 'model' }]);
    await expect(shell.getByTestId('artifact-access-list')).toHaveText('Model calls allowed');
    // The model got the page's prompt and system text, no tools, and at most 4096 output tokens.
    const asked = pageCalls(stub).at(-1)!;
    expect(lastUserText(asked)).toBe('Summarize the release');
    expect(bodyOf(asked)).toContain('Answer in plain text.');
    const body = asked.body as { tools?: unknown[]; max_tokens?: number; max_completion_tokens?: number };
    expect(body.tools ?? []).toEqual([]);
    const maxTokens = body.max_completion_tokens ?? body.max_tokens;
    if (maxTokens !== undefined) expect(maxTokens).toBeLessThanOrEqual(4096);

    // The grant holds, so the next call asks nothing; a second call while it runs is refused.
    let releaseHeld!: () => void;
    pageReplies.push({ chunks: ['First ', 'answer.'], holdAfterFirst: new Promise<void>((resolve) => { releaseHeld = resolve; }) });
    await clickedCall(app, TITLE, 'held', 'damocles.model.complete({ prompt: "Hold on" })');
    await expect.poll(() => pageCalls(stub).length).toBe(2);
    await expect(bar).toBeHidden();
    await actionCallsRefilled();
    await clickedCall(app, TITLE, 'second', 'damocles.model.complete({ prompt: "Another" })');
    expect(await settledCall(app, TITLE, 'second')).toEqual({ error: BUSY });
    releaseHeld();
    expect(await settledCall(app, TITLE, 'held')).toEqual({ value: 'First answer.' });
    await expect.poll(() => modelLines(home)).toBe(ledger + 2);
    expect(pageCalls(stub)).toHaveLength(2);

    // Closing the tab cancels its call: with the closed call's reply still held, the reopened page's call runs at once,
    // which core refuses while a call of the artifact is in flight.
    let releaseClosed!: () => void;
    pageReplies.push({ chunks: ['Never ', 'read.'], holdAfterFirst: new Promise<void>((resolve) => { releaseClosed = resolve; }) });
    await actionCallsRefilled();
    await clickedCall(app, TITLE, 'closed', 'damocles.model.complete({ prompt: "Closed tab" })');
    await expect.poll(() => pageCalls(stub).length).toBe(3);
    await artifactTabs(shell).getByTestId('editor-tab-close').click({ force: true });
    await expect(artifactTabs(shell)).toHaveCount(0);
    await postFromWebview(tab, { type: 'openArtifactTab', artifactId });
    await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
    await expect.poll(() => inArtifactPage<string>(app, TITLE, 'document.getElementById("heading")?.textContent ?? ""')).toBe(TITLE);
    pageReplies.push({ chunks: ['After the close.'] });
    await clickedCall(app, TITLE, 'reopened', 'damocles.model.complete({ prompt: "After the close" })');
    expect(await settledCall(app, TITLE, 'reopened')).toEqual({ value: 'After the close.' });
    releaseClosed();
    // The cancelled call ended before the stub sent its usage, so it has nothing to bill.
    await expect.poll(() => modelLines(home)).toBe(ledger + 3);

    // The status line's access list opens More; Reset access approvals clears the grant, and the next call asks again.
    await expect(shell.getByTestId('artifact-access-list')).toHaveText('Model calls allowed');
    await shell.getByTestId('artifact-access-list').click();
    const overlay = await readyOverlay(app);
    await expect(overlayMenu(overlay)).toBeVisible();
    await menuItem(overlay, 'resetAccess').click();
    await expect.poll(() => grantsOf(dir)).toEqual([]);
    await expect(shell.getByTestId('artifact-access-list')).toBeHidden();
    await clickedCall(app, TITLE, 'again', 'damocles.model.complete({ prompt: "Again" })');
    await expect(bar).toBeVisible({ timeout: 30_000 });
    await deny.click();
    expect(await settledCall(app, TITLE, 'again')).toEqual({ error: DENIED });

    // Past the chat's budget a call is refused before it asks, and bills nothing.
    await postFromWebview(tab, { type: 'setBudgetLimit', budgetUsd: 0.001 });
    await actionCallsRefilled();
    const ledgerBeforeBudget = modelLines(home);
    await clickedCall(app, TITLE, 'budget', 'damocles.model.complete({ prompt: "Past the budget" })');
    expect(await settledCall(app, TITLE, 'budget')).toEqual({ error: REFUSED });
    await expect(bar).toBeHidden();
    expect(modelLines(home)).toBe(ledgerBeforeBudget);
    expect(pageCalls(stub)).toHaveLength(4);
  } finally {
    await stub.close();
  }
});

test('a clicked download opens the Save dialog, one per click, and one without a click is cancelled; a clipboard write needs a click', async ({ clipboard, home, launch }) => {
  const stub = await startOpenAIStub();
  const saved = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-e2e-download-'));
  try {
    seedStubModel(home, stub.baseUrl);
    const { app } = await launch();
    const { tab, folder } = await chatWithSession(app, home);
    await writePage(app, stub, tab, folder);

    // A click starts one download: the Save dialog asks, and the file lands where it answered.
    const first = path.join(saved, 'first.json');
    await answerSaveDialog(app, first);
    await clickedCall(app, TITLE, 'download', 'document.getElementById("dl").click()');
    await expect.poll(() => fs.existsSync(first) && JSON.parse(fs.readFileSync(first, 'utf8')) as unknown, { timeout: 30_000 }).toEqual({ rows: 3 });
    expect(await saveDialogDefaults(app)).toEqual([expect.stringMatching(/data\.json$/)]);

    // Two downloads from one click: the second is cancelled.
    const second = path.join(saved, 'second.json');
    await answerSaveDialog(app, second);
    await actionCallsRefilled();
    await clickedCall(app, TITLE, 'twice', 'document.getElementById("dl").click(), document.getElementById("dl").click()');
    await expect.poll(() => fs.existsSync(second), { timeout: 30_000 }).toBe(true);
    await pause(1_000);
    expect(await saveDialogDefaults(app)).toHaveLength(2);

    // A download the page starts with no click is cancelled without a dialog, and main logs it once.
    expect(await inArtifactPage<string>(app, TITLE, 'document.getElementById("dl").click(); "clicked"')).toBe('clicked');
    await expect.poll(() => mainLog(home)).toContain('no click or key in the page before it');
    await pause(1_000);
    expect(await saveDialogDefaults(app)).toHaveLength(2);
    expect(fs.readdirSync(saved).sort()).toEqual(['first.json', 'second.json']);

    // navigator.clipboard.writeText is denied without a click and writes after one.
    await app.evaluate(({ webContents }, scheme) => webContents.getAllWebContents().find((contents) => contents.getURL().startsWith(scheme))!.focus(), ARTIFACT_SCHEME);
    await clipboard.writeText(app, 'before');
    expect(await inArtifactPage<string>(app, TITLE, 'navigator.clipboard.writeText("unclicked").then(() => "written", (error) => error.name)')).toBe('NotAllowedError');
    expect(await clipboard.readText(app)).toBe('before');
    await clickedCall(app, TITLE, 'write', 'navigator.clipboard.writeText("written by the page")');
    expect(await settledCall(app, TITLE, 'write')).toEqual({ value: null });
    await expect.poll(() => clipboard.readText(app)).toBe('written by the page');
  } finally {
    await stub.close();
    fs.rmSync(saved, { recursive: true, force: true });
  }
});

test("an imported page's notice shows once, from a 390 px pane to xl, and its send fills the composer under its first line without a run", async ({ home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const { app } = await launch();
    const { tab, folder } = await chatWithSession(app, home);
    await setContentSize(app, 1900, 1000);
    const dir = await writePage(app, stub, tab, folder);
    const shell = await shellPage(app);

    // An imported page beside it: core's meta.json with `imported`, as an import writes it.
    const own = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) as Record<string, unknown>;
    const importedName = 'imported-chart-0a1b2c3d';
    const imported = path.join(folder, importedName);
    fs.mkdirSync(imported, { recursive: true });
    fs.writeFileSync(path.join(imported, 'index.html'), actionPage(IMPORTED));
    fs.writeFileSync(path.join(imported, 'meta.json'), JSON.stringify({ ...own, title: IMPORTED, grants: [], imported: { at: new Date().toISOString(), file: 'chart.damocles-artifact', originalTitle: IMPORTED } }, null, 2));
    const artifactId = `${path.basename(folder)}.${importedName}`;
    await postFromWebview(tab, { type: 'openArtifactTab', artifactId });
    await expect(artifactTabs(shell)).toHaveCount(2);
    await expect(shell.getByTestId('artifact-imported')).toBeVisible({ timeout: 30_000 });
    await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });

    const notice = shell.getByTestId('artifact-imported-notice');
    for (const width of WIDTHS) {
      await paneWidth(shell, tabStatus(shell), width);
      await expect(notice).toBeVisible();
      await expect(notice).toHaveAttribute('role', 'note');
      await expect(notice).toContainText('Imported page. Its “Send to chat” buttons fill your message box in');
      await expect(notice.getByRole('button', { name: 'Got it', exact: true })).toBeVisible();
    }
    await notice.getByRole('button', { name: 'Got it', exact: true }).click();
    await expect(notice).toBeHidden();

    // Its send needs a click too, and then only fills the composer under the first line naming it; no run starts.
    expect(await inArtifactPage<string>(app, IMPORTED, 'damocles.chat.send("Unasked").then(() => "sent", (error) => error.message)')).toBe(NO_GESTURE);
    const turns = chatTurns(stub).length;
    await clickedCall(app, IMPORTED, 'send', 'damocles.chat.send("Plot the imported rows")');
    expect(await settledCall(app, IMPORTED, 'send')).toEqual({ value: null });
    await expect(chatInput(tab)).toHaveValue(/^From the artifact "Imported chart":\n/, { timeout: 15_000 });
    await expect(chatInput(tab)).toHaveValue(/Plot the imported rows/);
    await pause(1_500);
    expect(chatTurns(stub).length).toBe(turns);

    // The notice showed once: the reopened tab shows none.
    await artifactTabs(shell).filter({ hasText: IMPORTED }).getByTestId('editor-tab-close').click({ force: true });
    await expect(artifactTabs(shell)).toHaveCount(1);
    await postFromWebview(tab, { type: 'openArtifactTab', artifactId });
    await expect(artifactTabs(shell)).toHaveCount(2);
    await expect(shell.getByTestId('artifact-imported')).toBeVisible({ timeout: 30_000 });
    await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
    await pause(1_000);
    await expect(notice).toBeHidden();
  } finally {
    await stub.close();
  }
});
