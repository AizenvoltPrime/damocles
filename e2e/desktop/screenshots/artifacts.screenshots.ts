import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Locator, Page, TestInfo } from '@playwright/test';
import { folderKey } from '../../../src/core/workspace-folders/folder-key';
import { SHELL_CHANNELS } from '../../../src/desktop/preload/shell-channels';
import { artifactMeta, artifactPage, artifactTabs, chatWithSession, clickedCall, inArtifactPage, paneWidth, pastAllowProtection, send, settledCall, tabStatus } from '../support/artifacts';
import { approveDesign, DESIGN_APP, grounding, startDesignChat } from '../support/design';
import { forgeEnv, inAccounts, startStubOnTestCa, tokenSignIn } from '../support/forge';
import { chatById, chatIdOf, expect, nextChat, test } from '../support/fixtures';
import { git, initRepo } from '../support/git';
import { seedStubModel } from '../support/hermetic';
import { call, startOpenAIStub, type OpenAIStub, type StubReply } from '../support/openai-stub';
import { overlayViewState, readyOverlay } from '../support/overlay';
import { openProjectChat, setPageSize, shot, windowShot } from '../support/screenshots';
import { applyUserSettings, setContentSize } from '../support/settings';
import { shellPage, shellState } from '../support/shell';
import { clickRowAction, readyShell } from '../support/shell-ui';
import { answerSaveDialog, awaitTurnEnd, chatInput, postFromWebview, sendAndAwaitEcho } from '../support/ui';

// Review captures of every artifact screen's states at the design's three layout bands: base, a pane of about
// 390 px in a window of at least 900; lg, chat and editor side by side; xl, sidebar, chat and editor. Shell and overlay states
// are whole-window captures, so the artifact page's own view shows; chat webview states are captures of the chat page.
// Named <screen>-<state>-<band>.png under DAMOCLES_SCREENSHOT_DIR, else each test's output folder.

const BANDS = [
  { band: 'base', width: 1280, height: 900, pane: 390, chat: 390 },
  // the editor beside the chat takes what the window leaves it
  { band: 'lg', width: 1000, height: 900, pane: undefined, chat: 900 },
  { band: 'xl', width: 1600, height: 1000, pane: 820, chat: 1280 },
] as const;

const TITLE = 'Issue board';
const NAME = 'issue-board';
const REPO = 'astefanopoulos/damocles';
const PROJECT = 'acme-web';

interface Steps {
  // the pane sized to the band's pane width, when the state is in the editor
  readonly pane?: () => Locator;
  // runs after each resize, before the capture
  readonly open?: () => Promise<void>;
  // runs after each capture
  readonly close?: () => Promise<void>;
}

/** The whole window at each band, as `<name>-<band>`. */
async function windowBands(app: ElectronApplication, testInfo: TestInfo, name: string, steps: Steps = {}): Promise<void> {
  const shell = await shellPage(app);
  for (const band of BANDS) {
    await setContentSize(app, band.width, band.height);
    if (steps.pane && band.pane !== undefined) {
      await paneWidth(shell, steps.pane(), band.pane);
      // the sash drag selects the text it crosses
      await shell.evaluate(() => getSelection()?.removeAllRanges());
    }
    await steps.open?.();
    await windowShot(app, testInfo, `${name}-${band.band}`);
    await steps.close?.();
    // the overlay view covers the window until main hides it, and would take the next band's clicks
    await expect.poll(async () => (await overlayViewState(app)).visible).toBe(false);
  }
}

/** The chat page at each band's chat width, as `<name>-<band>`; the page's own size comes back afterwards. */
async function chatBands(tab: Page, testInfo: TestInfo, name: string, steps: Steps = {}): Promise<void> {
  for (const band of BANDS) {
    await setPageSize(tab, band.chat, 900);
    await steps.open?.();
    await shot(tab, testInfo, `${name}-${band.band}`);
    await steps.close?.();
  }
  await (await tab.context().newCDPSession(tab)).send('Emulation.clearDeviceMetricsOverride');
}

// An issue board that reads the project's issues as it opens and runs the call the test queues on its next click, as
// actionPage does.
const BOARD = [
  '<!doctype html>',
  '<html lang="en">',
  `<head><meta charset="utf-8"><title>${TITLE}</title>`,
  '<style>body{font-family:var(--damocles-font,system-ui);background:var(--damocles-bg,#fff);color:var(--damocles-text,#111);margin:0;padding:1.5rem;min-height:100vh;box-sizing:border-box}',
  'h1{font-size:1.25rem;margin:0 0 1rem}pre{white-space:pre-wrap;font-size:.75rem;opacity:.8}</style></head>',
  `<body><h1 id="heading">${TITLE}</h1><p>Open issues of ${REPO}, read as the page opens.</p><pre id="issues">Loading…</pre>`,
  '<script>',
  'window.__results = {};',
  'Promise.resolve().then(() => damocles.tools.call("ForgeIssues", {})).then((answer) => { document.getElementById("issues").textContent = answer.text; }, (error) => { document.getElementById("issues").textContent = String(error && error.message); });',
  'document.addEventListener("click", () => {',
  '  const next = window.__next;',
  '  if (!next) return;',
  '  window.__next = undefined;',
  '  window.__results[next.slot] = "pending";',
  '  Promise.resolve().then(next.run).then((value) => { window.__results[next.slot] = { value: value ?? null }; }, (error) => { window.__results[next.slot] = { error: String(error && error.message) }; });',
  '});',
  '</script>',
  '</body></html>',
  '',
].join('\n');
const THROWING = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>CI heatmap</title></head><body><main><h1>CI heatmap</h1></main><script>console.error("heatmap-logged"); throw new Error("heatmap-thrown");</script></body></html>\n';
const CLEAN = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>CI heatmap</title></head><body><main><h1>CI heatmap</h1><p>Rows</p></main></body></html>\n';

// design-bundles.spec.ts's design: one screen that passes FinishDesign's checks.
const DESIGN_MD = ['---', 'app: Laravel 11, Inertia, Vue 3, Tailwind 4', 'viewports:', '  primary: xl', '  checked: [sm, xl]', '  journey: []', '---', '# Dashboard', '', 'S1 lists contacts in a table with a search field and an Add contact button.', ''].join('\n');
const CONTACTS = [
  '<!doctype html>',
  '<html lang="en" data-ds-screen="S1" data-ds-states="default empty">',
  '<head><meta charset="utf-8"><title>Contacts</title><link rel="stylesheet" href="../tokens.css"></head>',
  '<body><main>',
  '<h1 style="color: var(--color-primary)">Contacts</h1>',
  '<input data-ds-component="Input" aria-label="Search contacts">',
  '<button data-ds-component="Button" data-ds-decision="D1">Add contact</button>',
  '<table data-ds-component="Table"><tr><td data-ds-bind="Contact.name">Ada Lovelace</td></tr></table>',
  '<p data-ds-state-only="empty">No contacts yet</p>',
  '</main></body></html>',
  '',
].join('\n');

async function runTurn(tab: Page, stub: OpenAIStub, prompt: string, replies: readonly StubReply[], done: string): Promise<void> {
  stub.replies.push(...replies);
  await send(tab, prompt);
  await expect(tab.getByText(done, { exact: true })).toBeVisible({ timeout: 90_000 });
  await awaitTurnEnd(tab);
}

const toolbar = (shell: Page): Locator => shell.getByRole('group', { name: 'Artifact toolbar' });

/** The export dialog from the toolbar's Export, or from More where the pane hides it. */
async function openExport(shell: Page, overlay: Page, title: string): Promise<void> {
  const exportButton = toolbar(shell).getByRole('button', { name: 'Export', exact: true });
  if (await exportButton.isVisible()) await exportButton.click();
  else {
    await toolbar(shell).getByRole('button', { name: 'More actions', exact: true }).click();
    await overlay.getByRole('menuitem', { name: 'Export…', exact: true }).click();
  }
  await expect(overlay.getByRole('dialog', { name: `Export ${title}`, exact: true })).toBeVisible();
}

test('the artifact tab and the chat: every state at base, lg and xl', async ({ home, launch }, testInfo: TestInfo) => {
  test.setTimeout(900_000);
  const started = await startStubOnTestCa(home);
  const openai = await startOpenAIStub();
  try {
    seedStubModel(home, openai.baseUrl, ['text', 'image']);
    await initRepo(home, home.project);
    await git(home, home.project, 'remote', 'add', 'origin', `${started.stub.github.webUrl}/${REPO}.git`);
    const { app } = await launch({ env: forgeEnv(started) });
    await inAccounts(app, (overlay) => tokenSignIn(overlay, 'github.com', 'ghp_stubAstefanopoulosRepo0000000001', 'astefanopoulos'));
    const { tab, folder } = await chatWithSession(app, home);
    const shell = await shellPage(app);
    const overlay = await readyOverlay(app);
    const chatId = path.basename(folder);
    const pane = (): Locator => tabStatus(shell);

    // The first write opens the tab, whose page asks to read GitHub issues.
    await runTurn(tab, openai, 'Show the open issues as a board', [call('write', { path: path.join(folder, NAME, 'index.html'), content: BOARD }), { chunks: ['Made the board.'] }], 'Made the board.');
    const forgeAsk = shell.getByRole('alertdialog', { name: 'This page wants to read GitHub issues (ForgeIssues).', exact: true });
    await expect(forgeAsk).toBeVisible({ timeout: 30_000 });
    await windowBands(app, testInfo, 'artifact-tab-approval-forge', { pane });
    await pastAllowProtection();
    await forgeAsk.getByRole('button', { name: 'Allow', exact: true }).click();
    await expect(forgeAsk).toBeHidden();
    await expect.poll(() => inArtifactPage<string>(app, TITLE, 'document.getElementById("issues").textContent')).toContain('GitHub');

    // A second run adds a version and the check's failed and passed notices for another page.
    const heatmap = path.join(folder, 'ci-heatmap', 'index.html');
    await runTurn(tab, openai, 'Add a CI heatmap and a footer', [
      call('write', { path: path.join(folder, NAME, 'index.html'), content: BOARD.replace('</body>', '<footer>Updated hourly</footer></body>') }),
      call('write', { path: heatmap, content: THROWING }),
      { chunks: ['Added them.'] },
      call('write', { path: heatmap, content: CLEAN }),
      { chunks: ['Fixed the heatmap.'] },
    ], 'Fixed the heatmap.');
    await artifactTabs(shell).filter({ hasText: 'CI heatmap' }).getByTestId('editor-tab-close').click({ force: true });
    await expect(artifactTabs(shell)).toHaveCount(1);
    await artifactTabs(shell).click();
    await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });

    // The tab's default state, the history popover, More, and the export dialog.
    await windowBands(app, testInfo, 'artifact-tab-default', { pane });
    await windowBands(app, testInfo, 'artifact-tab-history', {
      pane,
      open: async () => {
        await shell.getByRole('button', { name: /^v\d+, version history$/ }).click();
        await expect(overlay.getByRole('dialog', { name: 'Version history', exact: true })).toBeVisible();
      },
      close: async () => {
        await overlay.keyboard.press('Escape');
        await expect(overlay.getByRole('dialog', { name: 'Version history', exact: true })).toBeHidden();
      },
    });
    await windowBands(app, testInfo, 'artifact-tab-more', {
      pane,
      open: async () => {
        await toolbar(shell).getByRole('button', { name: 'More actions', exact: true }).click();
        await expect(overlay.getByRole('menuitem', { name: 'Copy path', exact: true })).toBeVisible();
      },
      close: async () => {
        await overlay.keyboard.press('Escape');
        await expect(overlay.getByRole('menuitem', { name: 'Copy path', exact: true })).toBeHidden();
      },
    });
    await windowBands(app, testInfo, 'artifact-tab-export', {
      pane,
      open: () => openExport(shell, overlay, TITLE),
      close: async () => {
        await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(overlay.getByRole('dialog', { name: `Export ${TITLE}`, exact: true })).toBeHidden();
      },
    });

    // The model's approval bar.
    const modelAsk = shell.getByRole('alertdialog', { name: 'This page wants to ask the model.', exact: true });
    await clickedCall(app, TITLE, 'model', 'damocles.model.complete({ prompt: "Summarize the open issues" })');
    await expect(modelAsk).toBeVisible({ timeout: 30_000 });
    await windowBands(app, testInfo, 'artifact-tab-approval-model', { pane });
    await modelAsk.getByRole('button', { name: 'Deny', exact: true }).click();
    expect(await settledCall(app, TITLE, 'model')).toEqual({ error: 'The user denied the model call.' });

    // A later error's bar, then with its console open.
    await inArtifactPage<string>(app, TITLE, 'setTimeout(() => { throw new Error("board-late"); }); console.error("board-logged-late"); "thrown"');
    await expect(shell.getByTestId('artifact-errors')).toBeVisible({ timeout: 30_000 });
    await windowBands(app, testInfo, 'artifact-tab-error', { pane });
    await windowBands(app, testInfo, 'artifact-tab-error-console', {
      pane,
      open: async () => {
        await shell.getByRole('button', { name: 'Show console', exact: true }).click();
        await expect(shell.getByRole('region', { name: 'Console', exact: true })).toBeVisible();
      },
      close: async () => {
        await shell.getByRole('button', { name: 'Hide console', exact: true }).click();
        await expect(shell.getByRole('region', { name: 'Console', exact: true })).toBeHidden();
      },
    });
    await shell.getByRole('button', { name: 'Dismiss errors', exact: true }).click();

    // The chat's cards, check notices, access notes, the screenshot card, the @ picker and the attached chip.
    // the check notice comes first: the next turn's cards push it out of the virtualized transcript
    await chatBands(tab, testInfo, 'chat-check-expanded', {
      open: async () => {
        const toggle = tab.getByRole('button', { name: 'First error', exact: true });
        if ((await toggle.getAttribute('aria-expanded')) === 'false') await toggle.click();
        await expect(tab.getByTestId('artifact-check-lines')).toBeVisible();
      },
    });
    const artifactId = `${chatId}.${NAME}`;
    await runTurn(tab, openai, 'Look at the board', [
      call('ToolSearch', { tools: ['artifacts'] }),
      call('ArtifactScreenshot', { artifact: artifactId, widths: [1280] }),
      { chunks: ['Looked at it.'] },
    ], 'Looked at it.');
    await chatBands(tab, testInfo, 'chat-transcript');
    await chatBands(tab, testInfo, 'chat-picker', {
      open: async () => {
        await chatInput(tab).fill('@iss');
        await expect(tab.getByRole('option', { name: new RegExp(`^${TITLE} `) })).toBeVisible();
      },
      close: async () => {
        await chatInput(tab).press('Escape');
        await chatInput(tab).fill('');
      },
    });
    await chatInput(tab).fill('@iss');
    await tab.getByRole('option', { name: new RegExp(`^${TITLE} `) }).click();
    await expect(tab.getByRole('button', { name: `Remove ${TITLE}`, exact: true })).toBeVisible();
    await chatBands(tab, testInfo, 'chat-attached');
    await tab.getByRole('button', { name: `Remove ${TITLE}`, exact: true }).click();

    // An imported copy beside it, with its notice; then removed, once its folder goes.
    const own = JSON.parse(fs.readFileSync(path.join(folder, NAME, 'meta.json'), 'utf8')) as Record<string, unknown>;
    const importedName = 'release-dashboard-0a1b2c3d';
    const imported = path.join(folder, importedName);
    fs.mkdirSync(imported, { recursive: true });
    fs.writeFileSync(path.join(imported, 'index.html'), artifactPage('Release dashboard'));
    fs.writeFileSync(path.join(imported, 'meta.json'), JSON.stringify({ ...own, title: 'Release dashboard', grants: [], imported: { at: new Date().toISOString(), file: 'release-dashboard.damocles-artifact', originalTitle: 'Release dashboard' } }, null, 2));
    await postFromWebview(tab, { type: 'openArtifactTab', artifactId: `${chatId}.${importedName}` });
    await expect(shell.getByTestId('artifact-imported-notice')).toBeVisible({ timeout: 30_000 });
    await windowBands(app, testInfo, 'artifact-tab-imported', { pane });
    fs.rmSync(imported, { recursive: true, force: true });
    await expect(tabStatus(shell)).toHaveAttribute('data-status', 'removed', { timeout: 30_000 });
    await windowBands(app, testInfo, 'artifact-tab-removed', { pane });
  } finally {
    await openai.close();
    await started.stub.close();
  }
});

interface Seed {
  readonly name: string;
  readonly title: string;
  readonly hoursAgo: number;
}

const SEEDS: Readonly<Record<string, readonly Seed[]>> = {
  'Release planning': [{ name: 'release-dashboard', title: 'Release dashboard', hoursAgo: 0.05 }, { name: 'bundle-size-report', title: 'Bundle size report', hoursAgo: 336 }, { name: 'release-notes-checklist', title: 'Release notes checklist', hoursAgo: 48 }],
  'Flaky test triage': [{ name: 'ci-heatmap', title: 'CI heatmap', hoursAgo: 24 }],
  'Onboarding docs': [],
};

test('the gallery panel, the gallery tab and deleting a chat: every state at base, lg and xl', async ({ foreground: _foreground, home, launch }, testInfo: TestInfo) => {
  test.setTimeout(900_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const dir = path.join(path.dirname(home.project), PROJECT);
    fs.mkdirSync(dir, { recursive: true });
    const { app } = await launch();
    const shell = await readyShell(app);
    const overlay = await readyOverlay(app);

    // The empty states first, in a project with no artifacts.
    const empty = await openProjectChat(app, home.project);
    await chatBands(empty, testInfo, 'gallery-panel-empty', {
      open: async () => {
        await empty.getByRole('button', { name: 'Artifacts 0', exact: true }).click();
        await expect(empty.getByRole('heading', { name: 'No artifacts yet', exact: true })).toBeVisible();
      },
      close: async () => {
        await empty.keyboard.press('Escape');
        await expect(empty.getByRole('heading', { name: 'No artifacts yet', exact: true })).toBeHidden();
      },
    });

    // acme-web's three chats and their artifacts, written as core leaves them, plus a deleted chat's.
    let tab = await openProjectChat(app, dir);
    const projectKey = (await shellState(app)).selected.projectKey!;
    const ids: Record<string, string> = {};
    for (const [index, title] of Object.keys(SEEDS).entries()) {
      if (index > 0) {
        const opened = nextChat(app, [tab]);
        await shell.evaluate((key) => window.damoclesShell!.newChat(key), projectKey);
        tab = await opened;
      }
      await sendAndAwaitEcho(tab, `Start ${title}`);
      ids[title] = await chatIdOf(app, tab);
      expect(await shell.evaluate(([chatId, name]) => window.damoclesShell!.renameChat(chatId, name), [ids[title]!, title] as const)).toEqual({ ok: true });
    }
    const artifacts = path.join(home.damoclesDir, 'artifacts');
    const project = { key: folderKey(dir), path: dir, name: PROJECT };
    const write = (chatId: string, seed: Seed): void => {
      const folder = path.join(artifacts, chatId, seed.name);
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, 'index.html'), artifactPage(seed.title));
      fs.writeFileSync(path.join(folder, 'meta.json'), artifactMeta(project, chatId, seed.title, new Date(Date.now() - seed.hoursAgo * 3_600_000)));
    };
    for (const [title, seeds] of Object.entries(SEEDS)) for (const seed of seeds) write(ids[title]!, seed);
    write('01900000-0000-7000-8000-00000000dead', { name: 'dependency-graph', title: 'Dependency graph', hoursAgo: 96 });
    await applyUserSettings(app, home, { 'damocles.desktop.artifacts.enabled': false });
    await applyUserSettings(app, home, { 'damocles.desktop.artifacts.enabled': true });
    expect(await shell.evaluate((chatId) => window.damoclesShell!.selectChat(chatId), ids['Release planning']!)).toEqual({ ok: true });
    const release = await chatById(app, ids['Release planning']!);
    await expect(chatInput(release)).toBeVisible();

    // The gallery panel, and its no-results state.
    const panelButton = release.getByRole('button', { name: 'Artifacts 5', exact: true });
    const search = release.getByLabel('Search artifacts', { exact: true });
    const closePanel = async (): Promise<void> => {
      await search.press('Escape');
      await expect(search).toBeHidden();
    };
    await chatBands(release, testInfo, 'gallery-panel-default', { open: async () => { await panelButton.click(); await expect(search).toBeVisible(); }, close: closePanel });
    await chatBands(release, testInfo, 'gallery-panel-no-results', {
      open: async () => {
        await panelButton.click();
        await search.fill('zzz');
        await expect(release.getByRole('heading', { name: 'No artifacts match “zzz”', exact: true })).toBeVisible();
      },
      close: closePanel,
    });

    // The gallery tab while its list waits, then loaded, filtered to nothing, a card's More and the delete confirmation.
    await app.evaluate(({ ipcMain }, channel) => {
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (event: unknown, ...args: unknown[]) => unknown> })._invokeHandlers;
      const answer = handlers.get(channel)!;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      (globalThis as unknown as { __e2eReleaseGalleryList: () => void }).__e2eReleaseGalleryList = release;
      handlers.set(channel, async (event, ...args) => {
        await gate;
        return answer(event, ...args);
      });
    }, SHELL_CHANNELS.artifactGalleryList);
    await panelButton.click();
    await release.getByRole('button', { name: 'Open in editor tab', exact: true }).click();
    const grid = shell.getByTestId('artifact-gallery');
    await expect(grid.getByRole('list', { name: 'Loading artifacts', exact: true })).toBeVisible();
    await windowBands(app, testInfo, 'gallery-tab-loading', { pane: () => grid });
    await app.evaluate(() => (globalThis as unknown as { __e2eReleaseGalleryList: () => void }).__e2eReleaseGalleryList());
    await expect(grid.getByRole('button', { name: /^More for / })).toHaveCount(5, { timeout: 30_000 });
    await windowBands(app, testInfo, 'gallery-tab-default', { pane: () => grid });
    await windowBands(app, testInfo, 'gallery-tab-card-more', {
      pane: () => grid,
      open: async () => {
        await grid.getByRole('button', { name: 'More for Bundle size report', exact: true }).click();
        await expect(overlay.getByRole('menuitem', { name: 'Delete…', exact: true })).toBeVisible();
      },
      close: async () => {
        await overlay.keyboard.press('Escape');
        await expect(overlay.getByRole('menuitem', { name: 'Delete…', exact: true })).toBeHidden();
      },
    });
    await windowBands(app, testInfo, 'gallery-tab-delete', {
      pane: () => grid,
      open: async () => {
        await grid.getByRole('button', { name: 'More for Bundle size report', exact: true }).click();
        await overlay.getByRole('menuitem', { name: 'Delete…', exact: true }).click();
        await expect(overlay.getByRole('alertdialog', { name: 'Delete Bundle size report?' })).toBeVisible();
      },
      close: async () => {
        await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(overlay.getByRole('alertdialog', { name: 'Delete Bundle size report?' })).toBeHidden();
      },
    });
    await windowBands(app, testInfo, 'gallery-tab-no-results', {
      pane: () => grid,
      open: async () => {
        await grid.getByLabel('Search artifacts', { exact: true }).fill('zzz');
        await expect(grid.getByRole('heading', { name: 'No artifacts match “zzz”', exact: true })).toBeVisible();
      },
      close: () => grid.getByLabel('Search artifacts', { exact: true }).fill(''),
    });

    // Deleting a chat: the sidebar's confirmation, unchecked and checked.
    const rowDelete = async (): Promise<void> => {
      await clickRowAction(shell, ids['Release planning']!, 'delete');
      await expect(overlay.getByLabel('Also delete its 3 artifacts', { exact: true })).toBeVisible();
    };
    const cancelDelete = async (): Promise<void> => {
      await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(overlay.getByLabel('Also delete its 3 artifacts', { exact: true })).toBeHidden();
    };
    await windowBands(app, testInfo, 'delete-chat-sidebar', { open: rowDelete, close: cancelDelete });
    await windowBands(app, testInfo, 'delete-chat-sidebar-checked', {
      open: async () => {
        await rowDelete();
        await overlay.getByLabel('Also delete its 3 artifacts', { exact: true }).click();
        await expect(overlay.getByRole('button', { name: 'Delete chat and 3 artifacts', exact: true })).toBeVisible();
      },
      close: cancelDelete,
    });
  } finally {
    await stub.close();
  }
});

test('export and import: the artifact summary with tools to approve again, a bad bundle, and the design export and import, at base, lg and xl', async ({ foreground: _foreground, home, launch }, testInfo: TestInfo) => {
  test.setTimeout(900_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    fs.cpSync(DESIGN_APP, home.project, { recursive: true });
    const { app } = await launch();
    const shell = await shellPage(app);
    const overlay = await readyOverlay(app);
    const parent = await openProjectChat(app, home.project);
    await setPageSize(parent, 900, 6000);

    // A design chat that finished v1, whose row exports it.
    const { design } = await startDesignChat(app, parent, stub, home, {
      fidelity: 'Static mockup',
      title: 'Dashboard redesign',
      script: (folder) => [
        ...grounding(folder, DESIGN_MD),
        call('write', { path: path.join(folder, 'screens', 'S1-contacts.html'), content: CONTACTS }),
        call('FinishDesign', { summary: 'The contacts list page.' }),
        { chunks: ['Read design v1.'] },
      ],
    });
    await approveDesign(design);
    await expect(design.getByTestId('design-header-version')).toHaveText('v1');
    await awaitTurnEnd(design);
    await expect(parent.getByText('Read design v1.', { exact: true })).toBeVisible({ timeout: 60_000 });
    await awaitTurnEnd(parent);
    await (await parent.context().newCDPSession(parent)).send('Emulation.clearDeviceMetricsOverride');
    const parentId = await chatIdOf(app, parent);
    const designId = await chatIdOf(app, design);
    expect(await shell.evaluate(([id, title]) => window.damoclesShell!.renameChat(id, title), [parentId, 'Release planning'] as const)).toEqual({ ok: true });
    const designExport = overlay.getByRole('dialog', { name: 'Export Dashboard redesign', exact: true });
    await windowBands(app, testInfo, 'export-import-design-export', {
      open: async () => {
        await clickRowAction(shell, designId, 'menu');
        await overlay.getByRole('menuitem', { name: 'Export design…', exact: true }).click();
        await expect(designExport).toBeVisible({ timeout: 30_000 });
      },
      close: async () => {
        await designExport.getByRole('button', { name: 'Cancel', exact: true }).click();
        await expect(designExport).toBeHidden();
      },
    });
    const designFile = path.join(home.root, 'dashboard-redesign-v1.damocles-design');
    await clickRowAction(shell, designId, 'menu');
    await overlay.getByRole('menuitem', { name: 'Export design…', exact: true }).click();
    await answerSaveDialog(app, designFile);
    await designExport.getByRole('button', { name: 'Export…', exact: true }).click();
    await expect.poll(() => fs.existsSync(designFile), { timeout: 60_000 }).toBe(true);

    // An artifact of the chat whose page holds grants for the model, a GitHub read and an MCP tool, exported as a bundle.
    const parentFolder = path.join(home.damoclesDir, 'artifacts', parentId, 'ci-heatmap');
    expect(await shell.evaluate((id) => window.damoclesShell!.selectChat(id), parentId)).toEqual({ ok: true });
    await expect(chatInput(parent)).toBeVisible();
    await runTurn(parent, stub, 'Show a CI heatmap', [call('write', { path: path.join(parentFolder, 'index.html'), content: CLEAN }), { chunks: ['Made the heatmap.'] }], 'Made the heatmap.');
    await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
    await expect.poll(() => fs.existsSync(path.join(parentFolder, 'versions', 'v1.json')), { timeout: 30_000 }).toBe(true);
    const meta = JSON.parse(fs.readFileSync(path.join(parentFolder, 'meta.json'), 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(path.join(parentFolder, 'meta.json'), JSON.stringify({ ...meta, grants: [{ kind: 'model' }, { kind: 'tool', name: 'ForgeIssues' }, { kind: 'tool', name: 'linear_search_issues', server: 'Linear' }] }, null, 2));
    const artifactFile = path.join(home.root, 'ci-heatmap.damocles-artifact');
    await answerSaveDialog(app, artifactFile);
    await openExport(shell, overlay, 'CI heatmap');
    await overlay.getByRole('button', { name: 'Export bundle…', exact: true }).click();
    await expect.poll(() => fs.existsSync(artifactFile), { timeout: 60_000 }).toBe(true);
    const badFile = path.join(home.root, 'broken.damocles-artifact');
    fs.writeFileSync(badFile, 'not a zip');

    const importFrom = (file: string): Promise<void> => app.evaluate(({ dialog }, pick) => {
      dialog.showOpenDialog = (() => Promise.resolve({ canceled: false, filePaths: [pick] })) as typeof dialog.showOpenDialog;
    }, file);
    const startImport = async (): Promise<void> => {
      await parent.getByRole('button', { name: /^Artifacts/ }).click();
      await parent.getByRole('button', { name: 'Import', exact: true }).click();
    };
    const cancel = async (dialog: Locator): Promise<void> => {
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(dialog).toBeHidden();
    };
    const artifactSummary = overlay.getByRole('dialog', { name: 'Import artifact', exact: true });
    const designSummary = overlay.getByRole('dialog', { name: 'Import design', exact: true });
    await windowBands(app, testInfo, 'export-import-import-artifact', {
      open: async () => {
        await importFrom(artifactFile);
        await startImport();
        await expect(artifactSummary).toBeVisible({ timeout: 60_000 });
      },
      close: () => cancel(artifactSummary),
    });
    await windowBands(app, testInfo, 'export-import-import-design', {
      open: async () => {
        await importFrom(designFile);
        await startImport();
        await expect(designSummary).toBeVisible({ timeout: 60_000 });
      },
      close: () => cancel(designSummary),
    });
    await windowBands(app, testInfo, 'export-import-error', {
      open: async () => {
        await importFrom(badFile);
        await startImport();
        await expect(overlay.getByRole('button', { name: 'Choose another file', exact: true })).toBeVisible({ timeout: 60_000 });
      },
      close: async () => {
        await overlay.keyboard.press('Escape');
        await expect(overlay.getByRole('button', { name: 'Choose another file', exact: true })).toBeHidden();
      },
    });
  } finally {
    await stub.close();
  }
});
