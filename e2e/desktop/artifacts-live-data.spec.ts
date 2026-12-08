import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { unzipSync } from 'fflate';
import { ARTIFACT_SCHEME, actionCallsRefilled, artifactTabs, chatWithSession, inArtifactPage, paneWidth, pastAllowProtection, send, settledCall, tabStatus, type CallOutcome } from './support/artifacts';
import { forgeEnv, inAccounts, startStubOnTestCa, tokenSignIn } from './support/forge';
import { CI_FIXTURES } from './support/forge-stub';
import { chatById, expect, nextChat, test } from './support/fixtures';
import { git, initRepo } from './support/git';
import { seedStubModel, writeUserSettings } from './support/hermetic';
import { call, startOpenAIStub, type OpenAIStub } from './support/openai-stub';
import { menuItem, overlayMenu, readyOverlay } from './support/overlay';
import { setContentSize } from './support/settings';
import { popupPage, popupToasts, SHELL_URL, shellPage, shellState } from './support/shell';
import { awaitCheckedTurnEnd, chatInput, hostMessages, postFromWebview, recordHostMessages } from './support/ui';

// A page's live data: damocles.tools.call reaches a GitHub or GitLab read tool or a read-only MCP tool, asks once per
// artifact in a bar over the dimmed page, and reads again on every open. Settings deny and ask rules win over the grant;
// write tools and MCP tools that are not read-only never run.

test.describe.configure({ timeout: 300_000 });

const TITLE = 'Issue board';
const NAME = 'issue-board';
// The pane widths the bars are checked at: the design's base breakpoint and its xl layout.
const WIDTHS = [390, 1280] as const;
const GITHUB = 'github.com';
const REPO = 'astefanopoulos/damocles';
const TOKEN = 'ghp_stubAstefanopoulosRepo0000000001';
const LOGIN = 'astefanopoulos';
const ISSUE = CI_FIXTURES.issue;
const MCP_SERVER = path.join(import.meta.dirname, 'support', 'mcp-stdio-server.cjs');
const MCP_TOOL = 'e2e_search';
// The name a page passes for the e2e server's read-only tool, and the grant core writes for it.
const MCP_CALL = 'mcp__e2e__e2e_search';
const MCP_GRANT = { kind: 'tool', name: MCP_TOOL, server: 'e2e' };
const FORGE_ASK = 'This page wants to read GitHub issues (ForgeIssues).';
const MCP_ASK = `This page wants to use the MCP tool ${MCP_TOOL} (e2e).`;
const DENIED = 'The user denied this page the tool ForgeIssues.';
const WRITE_REFUSED = 'ForgeComment changes GitHub or GitLab, so a page cannot use it. The page can send a request to the chat instead.';
const neither = (name: string): string => `A page can use only GitHub and GitLab reads and read-only MCP tools, and ${name} is neither.`;
const NOT_READ_ONLY = 'The MCP tool e2e_delete (e2e) is not marked read-only, so a page cannot use it. The page can send a request to the chat instead.';
const DENY_RULE = 'Permission denied by a rule in your Damocles settings.';
const SOURCE = 'Issue triage';
const TARGET = 'Release planning';
const BUNDLE_FILE = `${NAME}.damocles-artifact`;

const viewShown = (app: ElectronApplication): Promise<boolean> => app.evaluate(({ BrowserWindow, WebContentsView }, [scheme, shellUrl]) => BrowserWindow.getAllWindows()
  .find((win) => win.webContents.getURL().startsWith(shellUrl))!.contentView.children
  .some((child) => child instanceof WebContentsView && child.getVisible() && child.webContents.getURL().startsWith(scheme)), [ARTIFACT_SCHEME, SHELL_URL] as const);
const grantsOf = (dir: string): unknown => (JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) as { grants?: unknown }).grants;
// A tool call resolves to {text, isError}.
const read = (text: string): CallOutcome => ({ value: { text: expect.stringContaining(text) as unknown as string, isError: false } });

/**
 * A page that calls `name` with `input` as it loads, into `window.__results.load`, and runs `run(slot, name, input)` on
 * request; each slot holds 'pending', `{value}` or `{error}` (the rejection's message), as actionPage's do.
 */
const livePage = (name: string, input: unknown): string => [
  '<!doctype html>',
  '<html lang="en">',
  `<head><meta charset="utf-8"><title>${TITLE}</title></head>`,
  `<body style="min-height: 100vh; margin: 0"><h1 id="heading">${TITLE}</h1>`,
  '<script>',
  'window.__results = {};',
  'window.run = (slot, name, input) => {',
  '  window.__results[slot] = "pending";',
  '  Promise.resolve().then(() => damocles.tools.call(name, input)).then((value) => { window.__results[slot] = { value: value ?? null }; }, (error) => { window.__results[slot] = { error: String(error && error.message) }; });',
  '  return true;',
  '};',
  `run("load", ${JSON.stringify(name)}, ${JSON.stringify(input)});`,
  '</script>',
  '</body></html>',
  '',
].join('\n');

const toolbar = (shell: Page): Locator => shell.getByRole('group', { name: 'Artifact toolbar' });
const bar = (shell: Page, name: string): Locator => shell.getByRole('alertdialog', { name, exact: true });
const timeOrigin = (app: ElectronApplication, title = TITLE): Promise<number> => inArtifactPage<number>(app, title, 'performance.timeOrigin');

/** Starts `code` (a `run(...)` call) in the page without waiting for it to settle. */
const start = (app: ElectronApplication, code: string): Promise<boolean> => inArtifactPage<boolean>(app, TITLE, code);

/** Reloads the tab from its toolbar and waits until the page loaded again; returns the new load's time origin. */
async function reload(app: ElectronApplication, shell: Page): Promise<number> {
  const before = await timeOrigin(app);
  await toolbar(shell).getByRole('button', { name: 'Reload', exact: true }).click();
  let after = before;
  await expect.poll(async () => (after = await timeOrigin(app))).not.toBe(before);
  return after;
}

/** Waits until the bar's Allow takes input, then allows. */
async function allow(ask: Locator): Promise<void> {
  await expect(ask.getByRole('button', { name: 'Deny', exact: true })).toBeFocused();
  await pastAllowProtection();
  await ask.getByRole('button', { name: 'Allow', exact: true }).click();
  await expect(ask).toBeHidden();
}

/** Has the agent write the page, and waits until its tab shows it. */
async function writePage(app: ElectronApplication, stub: OpenAIStub, tab: Page, folder: string, page: string): Promise<string> {
  const dir = path.join(folder, NAME);
  stub.replies.push(call('write', { path: path.join(dir, 'index.html'), content: page }), { chunks: ['Made the board.'] });
  await send(tab, 'Show the open issues as a board');
  await expect(tab.getByText('Made the board.', { exact: true })).toBeVisible({ timeout: 90_000 });
  await awaitCheckedTurnEnd(tab);
  const shell = await shellPage(app);
  await expect(artifactTabs(shell)).toHaveCount(1, { timeout: 30_000 });
  await expect.poll(() => inArtifactPage<string>(app, TITLE, 'document.getElementById("heading")?.textContent ?? ""')).toBe(TITLE);
  return dir;
}

test('a GitHub issues read asks once, then reads on every open; a deny rule blocks, an ask rule asks every call, and write tools never run', async ({ home, launch }) => {
  const started = await startStubOnTestCa(home);
  const openai = await startOpenAIStub();
  try {
    const { stub } = started;
    seedStubModel(home, openai.baseUrl);
    await initRepo(home, home.project);
    await git(home, home.project, 'remote', 'add', 'origin', `${stub.github.webUrl}/${REPO}.git`);
    const { app } = await launch({ env: forgeEnv(started) });
    await inAccounts(app, (overlay) => tokenSignIn(overlay, GITHUB, TOKEN, LOGIN));
    const { tab, folder } = await chatWithSession(app, home);
    await setContentSize(app, 1900, 1000);
    const shell = await shellPage(app);
    const ask = bar(shell, FORGE_ASK);

    // The page's first read asks at a 390 px pane, with focus on Deny and the page behind its last frame; Deny tells the page.
    const dir = await writePage(app, openai, tab, folder, livePage('ForgeIssues', {}));
    await expect(ask).toBeVisible({ timeout: 30_000 });
    await paneWidth(shell, tabStatus(shell), WIDTHS[0]);
    await expect(ask).toBeVisible();
    await expect(ask.getByRole('button', { name: 'Deny', exact: true })).toBeFocused();
    await expect(ask.getByRole('button', { name: 'Allow', exact: true })).toBeVisible();
    await expect(ask).toHaveAccessibleDescription('It reads with your GitHub account and changes nothing. Asked once for this artifact.');
    await expect(shell.getByTestId('artifact-last-frame')).toBeVisible();
    // the last frame stays dimmed (--d-opacity-disabled) once its entrance ends
    await expect(shell.getByTestId('artifact-last-frame')).toHaveCSS('opacity', '0.48');
    // resizing the pane while the bar asks keeps the page hidden behind its last frame
    expect(await viewShown(app)).toBe(false);
    await ask.getByRole('button', { name: 'Deny', exact: true }).click();
    expect(await settledCall(app, TITLE, 'load')).toEqual({ error: DENIED });
    await expect(ask).toBeHidden();
    await expect(tab.getByText(`Denied ForgeIssues for ${TITLE} · from the artifact tab`, { exact: true })).toBeVisible();
    expect(grantsOf(dir)).toEqual([]);

    // At xl the next open asks again; Allow reads the issues, stores the grant and notes the chat.
    await paneWidth(shell, tabStatus(shell), WIDTHS[1]);
    await reload(app, shell);
    await expect(ask).toBeVisible({ timeout: 30_000 });
    await allow(ask);
    expect(await settledCall(app, TITLE, 'load')).toEqual(read(ISSUE.title));
    expect(grantsOf(dir)).toEqual([{ kind: 'tool', name: 'ForgeIssues' }]);
    await expect(tab.getByText(`Allowed ForgeIssues for ${TITLE} · from the artifact tab`, { exact: true })).toBeVisible();
    await expect(shell.getByTestId('artifact-access-list')).toHaveText('ForgeIssues allowed');

    // The grant survives a reload and the tab's close and reopen: each open reads again and asks nothing.
    await reload(app, shell);
    expect(await settledCall(app, TITLE, 'load')).toEqual(read(ISSUE.title));
    await expect(ask).toBeHidden();
    const artifactId = `${path.basename(folder)}.${NAME}`;
    await artifactTabs(shell).getByTestId('editor-tab-close').click({ force: true });
    await expect(artifactTabs(shell)).toHaveCount(0);
    await postFromWebview(tab, { type: 'openArtifactTab', artifactId });
    await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
    expect(await settledCall(app, TITLE, 'load')).toEqual(read(ISSUE.title));
    await expect(ask).toBeHidden();

    // Write tools, tools outside the read set and input the tool's schema refuses never run and never ask.
    await start(app, 'run("comment", "ForgeComment", { number: 12, body: "From the page" })');
    await start(app, 'run("write", "Write", { path: "x.txt", content: "From the page" })');
    await start(app, 'run("bash", "Bash", { command: "echo from-the-page" })');
    expect(await settledCall(app, TITLE, 'comment')).toEqual({ error: WRITE_REFUSED });
    expect(await settledCall(app, TITLE, 'write')).toEqual({ error: neither('Write') });
    expect(await settledCall(app, TITLE, 'bash')).toEqual({ error: neither('Bash') });
    await actionCallsRefilled(2);
    await start(app, 'run("bad", "ForgeIssues", { state: 42 })');
    expect(await settledCall(app, TITLE, 'bad')).toEqual({ error: expect.stringMatching(/^The input does not fit the tool ForgeIssues: /) as unknown as string });
    await expect(ask).toBeHidden();
    expect(stub.github.forgeWrites).toEqual([]);
    expect(fs.existsSync(path.join(home.project, 'x.txt'))).toBe(false);

    // A deny rule for the project refuses before any bar, though the grant stays.
    writeUserSettings(home, { permissions: { deny: [`ForgeIssues(${GITHUB}/${REPO})`] } });
    await expect(async () => {
      await reload(app, shell);
      expect(await settledCall(app, TITLE, 'load')).toEqual({ error: DENY_RULE });
    }).toPass({ timeout: 60_000 });
    await expect(ask).toBeHidden();
    expect(grantsOf(dir)).toEqual([{ kind: 'tool', name: 'ForgeIssues' }]);

    // An ask rule shows the bar on every call despite the grant, and its answers store nothing.
    writeUserSettings(home, { permissions: { ask: [`ForgeIssues(${GITHUB}/${REPO})`] } });
    await expect(async () => {
      await reload(app, shell);
      await expect(ask).toBeVisible({ timeout: 5_000 });
    }).toPass({ timeout: 60_000 });
    await expect(ask).toHaveAccessibleDescription('It reads with your GitHub account and changes nothing. Your settings ask on every call.');
    await allow(ask);
    expect(await settledCall(app, TITLE, 'load')).toEqual(read(ISSUE.title));
    await reload(app, shell);
    await expect(ask).toBeVisible({ timeout: 30_000 });
    await ask.getByRole('button', { name: 'Deny', exact: true }).click();
    expect(await settledCall(app, TITLE, 'load')).toEqual({ error: DENIED });
    expect(grantsOf(dir)).toEqual([{ kind: 'tool', name: 'ForgeIssues' }]);

    // With no rule the grant decides again; Reset access approvals clears it, and the next open asks.
    writeUserSettings(home, { permissions: {} });
    await expect(async () => {
      await reload(app, shell);
      expect(await settledCall(app, TITLE, 'load', 5_000)).toEqual(read(ISSUE.title));
    }).toPass({ timeout: 60_000 });
    await shell.getByTestId('artifact-access-list').click();
    const overlay = await readyOverlay(app);
    await expect(overlayMenu(overlay)).toBeVisible();
    await menuItem(overlay, 'resetAccess').click();
    await expect.poll(() => grantsOf(dir)).toEqual([]);
    await expect(shell.getByTestId('artifact-access-list')).toBeHidden();
    await reload(app, shell);
    await expect(ask).toBeVisible({ timeout: 30_000 });
    await ask.getByRole('button', { name: 'Deny', exact: true }).click();
    expect(await settledCall(app, TITLE, 'load')).toEqual({ error: DENIED });
  } finally {
    await openai.close();
    await started.stub.close();
  }
});

/** Makes main's Save dialog answer `file`, and its Open dialog too. */
const stubDialogs = (app: ElectronApplication, file: string): Promise<void> => app.evaluate(({ dialog }, target) => {
  dialog.showSaveDialog = (() => Promise.resolve({ canceled: false, filePath: target })) as typeof dialog.showSaveDialog;
  dialog.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [target] })) as typeof dialog.showOpenDialog;
}, file);

const mcpCalls = (log: string): { name: string }[] => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { name: string }) : []);

test('a read-only MCP tool asks once and reads, one that is not read-only never runs, and a bundle lists the granted tool for approval again', async ({ home, launch }) => {
  const openai = await startOpenAIStub();
  const log = path.join(home.root, 'mcp-calls.jsonl');
  try {
    seedStubModel(home, openai.baseUrl);
    fs.mkdirSync(home.damoclesDir, { recursive: true });
    fs.writeFileSync(path.join(home.damoclesDir, 'mcp.json'), JSON.stringify({ mcpServers: { e2e: { command: process.execPath, args: [MCP_SERVER], env: { E2E_MCP_CALL_LOG: log } } } }, null, 2));
    const { app } = await launch();
    const { tab: source, folder } = await chatWithSession(app, home);
    const shell = await shellPage(app);
    const sourceId = path.basename(folder);
    expect(await shell.evaluate(([id, title]) => window.damoclesShell!.renameChat(id, title), [sourceId, SOURCE] as const)).toEqual({ ok: true });
    await recordHostMessages(source);
    await expect.poll(async () => {
      await postFromWebview(source, { type: 'requestMcpStatus' });
      const servers = ((await hostMessages(source, 'mcpServerStatus')).at(-1)?.['servers'] as { name: string; status: string }[] | undefined) ?? [];
      return servers.find((each) => each.name === 'e2e')?.status;
    }, { timeout: 60_000 }).toBe('connected');
    await setContentSize(app, 1900, 1000);
    const ask = bar(shell, MCP_ASK);

    // At a 390 px pane the first call asks; Allow runs it once on the chat's MCP client and drops its image.
    const dir = await writePage(app, openai, source, folder, livePage(MCP_CALL, { query: 'auth' }));
    await expect(ask).toBeVisible({ timeout: 30_000 });
    await paneWidth(shell, tabStatus(shell), WIDTHS[0]);
    await expect(ask).toBeVisible();
    await expect(ask).toHaveAccessibleDescription('Its server marks it read-only. Asked once for this artifact.');
    await allow(ask);
    const first = await settledCall(app, TITLE, 'load');
    expect(first).toEqual(read('2 issues match auth'));
    expect(JSON.stringify(first)).not.toContain('iVBOR');
    expect(grantsOf(dir)).toEqual([MCP_GRANT]);
    await expect(source.getByText(`Allowed the MCP tool ${MCP_TOOL} (e2e) for ${TITLE} · from the artifact tab`, { exact: true })).toBeVisible();
    await expect.poll(() => mcpCalls(log).map((each) => each.name)).toEqual([MCP_TOOL]);

    // The grant holds across a reload; the server's destructive tool is refused and never reaches the server.
    await reload(app, shell);
    expect(await settledCall(app, TITLE, 'load')).toEqual(read('2 issues match auth'));
    await expect(ask).toBeHidden();
    await start(app, 'run("delete", "mcp__e2e__e2e_delete", { id: 12 })');
    expect(await settledCall(app, TITLE, 'delete')).toEqual({ error: NOT_READ_ONLY });
    await expect(ask).toBeHidden();
    expect(mcpCalls(log).map((each) => each.name)).toEqual([MCP_TOOL, MCP_TOOL]);

    // Export at xl: bundle.json names the granted tool, never as a grant.
    await paneWidth(shell, tabStatus(shell), WIDTHS[1]);
    await expect(shell.getByTestId('artifact-access-list')).toHaveText(`${MCP_TOOL} (e2e) allowed`);
    const file = path.join(home.root, BUNDLE_FILE);
    await stubDialogs(app, file);
    const overlay = await readyOverlay(app);
    await toolbar(shell).getByRole('button', { name: 'Export', exact: true }).click();
    const exporting = overlay.getByRole('dialog', { name: `Export ${TITLE}`, exact: true });
    await exporting.getByRole('button', { name: 'Export bundle…', exact: true }).click();
    const popup = await popupPage(app, 30_000);
    await expect(popupToasts(popup).getByText(`Exported ${TITLE} to ${BUNDLE_FILE}.`, { exact: true })).toBeVisible({ timeout: 60_000 });
    const entries = unzipSync(new Uint8Array(fs.readFileSync(file)));
    const bundle = JSON.parse(Buffer.from(entries['bundle.json']!).toString('utf8')) as Record<string, unknown>;
    expect(bundle['tools']).toEqual([MCP_GRANT]);
    expect(Object.keys(bundle)).not.toContain('grants');

    // Import into a second chat: the summary lists the tool under "Needs approval again", and the copy holds no grant.
    const projectKey = (await shellState(app)).selected.projectKey!;
    const opened = nextChat(app, [source]);
    await shell.evaluate((key) => window.damoclesShell!.newChat(key), projectKey);
    await send(await opened, 'Start planning');
    let targetId: string | undefined;
    await expect.poll(async () => {
      targetId = (await shellState(app)).selected.chatId;
      return targetId !== undefined && !targetId.startsWith('new:') && targetId !== sourceId;
    }, { timeout: 60_000 }).toBe(true);
    const target = await chatById(app, targetId!);
    await awaitCheckedTurnEnd(target);
    expect(await shell.evaluate(([id, title]) => window.damoclesShell!.renameChat(id, title), [targetId!, TARGET] as const)).toEqual({ ok: true });
    await expect(chatInput(target)).toBeVisible();
    await target.getByRole('button', { name: /^Artifacts/ }).click();
    await target.getByRole('button', { name: 'Import', exact: true }).click();
    const summary = overlay.getByRole('dialog', { name: 'Import artifact', exact: true });
    await expect(summary).toBeVisible({ timeout: 60_000 });
    const needs = summary.getByRole('region', { name: 'Needs approval again', exact: true });
    await expect(needs).toBeVisible();
    await expect(needs.getByTestId('bundle-import-tool')).toHaveCount(1);
    await expect(needs.getByTestId('bundle-import-tool').getByText(`MCP tool ${MCP_TOOL}`, { exact: true })).toBeVisible();
    await expect(needs.getByTestId('bundle-import-tool').getByText('From the e2e server', { exact: true })).toBeVisible();
    await expect(summary.getByTestId('bundle-import-no-tools')).toHaveCount(0);
    await summary.getByRole('button', { name: `Import into ${TARGET}`, exact: true }).click();
    const toast = popupToasts(popup).filter({ hasText: `Imported ${TITLE} into ${TARGET}.` });
    await expect(toast.first()).toBeVisible({ timeout: 60_000 });
    const landed = path.join(path.dirname(folder), targetId!);
    await expect.poll(() => (fs.existsSync(landed) ? fs.readdirSync(landed).filter((name) => name.startsWith(`${NAME}-`)) : [])).toHaveLength(1);
    const copy = path.join(landed, fs.readdirSync(landed).find((name) => name.startsWith(`${NAME}-`))!);
    expect(grantsOf(copy)).toEqual([]);

    // The imported page asks again at xl as it opens.
    await toast.first().getByRole('button', { name: 'Open', exact: true }).click();
    await expect(shell.getByTestId('artifact-imported')).toBeVisible({ timeout: 30_000 });
    await expect(ask).toBeVisible({ timeout: 30_000 });
    await expect(ask.getByRole('button', { name: 'Deny', exact: true })).toBeFocused();
    await ask.getByRole('button', { name: 'Deny', exact: true }).click();
    await expect(ask).toBeHidden();
    await expect(target.getByText(`Denied the MCP tool ${MCP_TOOL} (e2e) for ${TITLE} · from the artifact tab`, { exact: true })).toBeVisible();
    expect(grantsOf(copy)).toEqual([]);
    expect(mcpCalls(log).map((each) => each.name)).toEqual([MCP_TOOL, MCP_TOOL]);
  } finally {
    await openai.close();
  }
});
