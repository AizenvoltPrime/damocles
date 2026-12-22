import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { mainLog } from './support/app';
import { ARTIFACT_SCHEME, artifactPage, artifactPageOf, artifactTabs, artifactViews, chatWithSession, inArtifactView, loadedAt, paneWidth, send, tabStatus } from './support/artifacts';
import { manifestTree, versionsOnDisk } from './support/artifact-versions';
import { focusedPage, windowViews } from './support/browser';
import { withClipboardLock } from './support/clipboard';
import { codeEditor, editorShows, editorTab, quickOpen, quickPick } from './support/editor';
import { chatById, expect, nextChat, selectChatPage, test } from './support/fixtures';
import { seedStubModel } from './support/hermetic';
import { agentRequests, call, lastToolResult, startOpenAIStub, type OpenAIStub } from './support/openai-stub';
import { menuItem, readyOverlay } from './support/overlay';
import { setPageSize } from './support/screenshots';
import { applyUserSettings, setContentSize } from './support/settings';
import { onMainWindow, pressKeys, PRIMARY, shellPage } from './support/shell';
import { openTerminal, terminalPane, useTestProfile } from './support/terminal';
import { awaitCheckedTurnEnd, sendAndAwaitEcho, setLook } from './support/ui';

// A page the agent writes under ~/.damocles/artifacts/<chat>/<name>/ opens in a sandboxed editor tab beside the chat, on main's
// damocles-artifact scheme with the network off, and reloads whenever any writer changes one of its files.

test.describe.configure({ timeout: 300_000 });

const TITLE = 'Release dashboard';

// The page hangs its renderer on a click, so only a test that clicks into the view reaches the stopped state. It logs
// LOOPING first, which main still receives once the renderer hangs.
const LOOPING = 'release-dashboard: looping';
const PAGE = (heading: string): string => [
  '<!doctype html>',
  '<html lang="en">',
  `<head><meta charset="utf-8"><title>${TITLE}</title><script type="module" src="assets/m.js"></script></head>`,
  `<body style="font-family: var(--damocles-font)"><h1 id="heading">${heading}</h1>`,
  `<script>addEventListener("click", () => { console.log(${JSON.stringify(LOOPING)}); for (;;) {} });</script>`,
  '</body></html>',
  '',
].join('\n');
const MODULE = 'import { mark } from "./mark.js"; mark();\n';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest of a png')]);
const MARK = 'export const mark = () => { document.documentElement.dataset.module = "ran"; };\n';

/** Has the agent write the dashboard into `folder` and waits for its tab to show the page. */
async function writeDashboard(app: ElectronApplication, stub: OpenAIStub, tab: Page, folder: string): Promise<string> {
  const page = path.join(folder, 'release-dashboard', 'index.html');
  stub.replies.push(call('write', { path: page, content: PAGE('v1') }), { chunks: ['Made the dashboard.'] });
  await send(tab, 'Show the release as a dashboard');
  await expect(tab.getByText('Made the dashboard.')).toBeVisible({ timeout: 60_000 });
  await awaitCheckedTurnEnd(tab);
  const shell = await shellPage(app);
  await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
  return page;
}

interface Witness {
  readonly port: number;
  seen(): number;
  close(): Promise<void>;
}

/** A loopback server that counts every connection that reaches it. */
async function startWitness(): Promise<Witness> {
  let seen = 0;
  const server = http.createServer((_request, response) => response.end('reached'));
  server.on('connection', () => seen++);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    seen: () => seen,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

test('a Write opens one tab with no prompt; an Edit and another writer reload it; the page is offline, locked to its origin, themed and loads its modules', async ({ home, launch }) => {
  const stub = await startOpenAIStub();
  const witness = await startWitness();
  try {
    seedStubModel(home, stub.baseUrl);
    const { app } = await launch();
    const { tab, folder } = await chatWithSession(app, home);
    const assets = path.join(folder, 'release-dashboard', 'assets');
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(path.join(assets, 'm.js'), MODULE);
    fs.writeFileSync(path.join(assets, 'mark.js'), MARK);

    // Default mode: the Write runs with no permission card and opens exactly one tab in the writing chat.
    const page = await writeDashboard(app, stub, tab, folder);
    await expect(tab.getByRole('region', { name: 'Permission request' })).toHaveCount(0);
    const shell = await shellPage(app);
    await expect(artifactTabs(shell)).toHaveCount(1);
    expect(await artifactViews(app)).toBe(1);
    await expect.poll(() => inArtifactView<string>(app, 'document.getElementById("heading")?.textContent ?? ""')).toBe('v1');
    const meta = JSON.parse(fs.readFileSync(path.join(folder, 'release-dashboard', 'meta.json'), 'utf8')) as { title: string; chatId: string };
    expect(meta).toMatchObject({ schemaVersion: 1, title: TITLE, chatId: path.basename(folder) });

    // Module scripts in assets/ load from the page's own origin, without corsEnabled on the scheme.
    await expect.poll(() => inArtifactView<string>(app, 'document.documentElement.dataset.module ?? ""')).toBe('ran');

    // An Edit reloads the page.
    let before = await loadedAt(app);
    stub.replies.push(call('Edit', { file_path: page, old_string: '>v1<', new_string: '>v2<' }), { chunks: ['Edited it.'] });
    await send(tab, 'Bump the heading');
    await expect(tab.getByText('Edited it.')).toBeVisible({ timeout: 60_000 });
    await awaitCheckedTurnEnd(tab);
    expect(fs.readFileSync(page, 'utf8'), lastToolResult(stub)).toContain('>v2<');
    await expect.poll(() => inArtifactView<string>(app, 'document.getElementById("heading")?.textContent ?? ""')).toBe('v2');
    expect(await loadedAt(app)).not.toBe(before);

    // A write by another writer (the test, as a shell download would be) to a file below assets/ reloads it too.
    before = await loadedAt(app);
    fs.writeFileSync(path.join(assets, 'mark.js'), MARK.replace('"ran"', '"ran again"'));
    await expect.poll(() => inArtifactView<string>(app, 'document.documentElement.dataset.module ?? ""'), { timeout: 15_000 }).toBe('ran again');
    expect(await loadedAt(app)).not.toBe(before);

    // The network is off: a fetch to a loopback server never reaches it.
    const fetched = await inArtifactView<string>(app, `fetch("http://127.0.0.1:${witness.port}/").then(() => "reached", () => "refused")`);
    expect(fetched).toBe('refused');
    expect(witness.seen()).toBe(0);

    // The page cannot navigate off its own origin.
    const origin = await inArtifactView<string>(app, 'location.origin');
    expect(origin).toMatch(/^damocles-artifact:\/\/[0-9a-f]{32}$/);
    await inArtifactView<string>(app, 'location.href = "https://example.com/"; "asked"');
    // main logs the view's first refused navigation right after preventing it
    await expect.poll(() => mainLog(home)).toContain('[security] blocked a locked view\'s navigation to "https://example.com"');
    expect(await inArtifactView<string>(app, 'location.origin')).toBe(origin);
    expect(witness.seen()).toBe(0);

    // The theme's variables and font: the font loads from the reserved path, and the variables follow a theme change.
    const fontFamily = await inArtifactView<string>(app, 'getComputedStyle(document.documentElement).getPropertyValue("--damocles-font")');
    expect(fontFamily.trim()).not.toBe('');
    const loadedFonts = await inArtifactView<string[]>(app, `document.fonts.load("16px " + ${JSON.stringify(fontFamily.trim())}).then((faces) => faces.map((face) => face.status))`);
    expect(loadedFonts).toContain('loaded');
    // The theme sheet declares its faces only at the reserved path, and the page's CSP allows fonts only from its own origin.
    const firstFamily = fontFamily.trim().split(',')[0]!.trim().replace(/^["']|["']$/g, '');
    const loadedFamilies = (await inArtifactView<string[]>(app, '[...document.fonts].filter((face) => face.status === "loaded").map((face) => face.family)')).map((family) => family.replace(/^["']|["']$/g, ''));
    expect(loadedFamilies).toContain(firstFamily);

    // setLook waits for main's theme, not the page's sheet; the sheet's one :root rule sets color-scheme with the variables.
    await setLook(app, 'dark');
    // prefers-color-scheme is not asserted: Playwright emulates a light scheme in every page it attaches to.
    await expect.poll(() => inArtifactView<string>(app, 'getComputedStyle(document.documentElement).colorScheme')).toBe('dark');
    const darkBg = await inArtifactView<string>(app, 'getComputedStyle(document.documentElement).getPropertyValue("--damocles-bg")');
    await setLook(app, 'light');
    await expect.poll(() => inArtifactView<string>(app, 'getComputedStyle(document.documentElement).getPropertyValue("--damocles-bg")')).not.toBe(darkBg);
    await expect.poll(() => inArtifactView<string>(app, 'getComputedStyle(document.documentElement).colorScheme')).toBe('light');
  } finally {
    await witness.close();
    await stub.close();
  }
});

// The parts of the design's chat and artifact tab journeys this feature owns, at a base and an xl width.
test('the first card opens the tab; the toolbar keeps its names from a 390 px pane to the xl layout; More copies the path', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const { app } = await launch();
    const { tab, folder } = await chatWithSession(app, home);
    await setContentSize(app, 1900, 1000);
    const page = await writeDashboard(app, stub, tab, folder);
    const shell = await shellPage(app);

    // The chat journey's first step, at both of its widths: the rich card's Open button.
    await setPageSize(tab, 390, 900);
    await expect(tab.getByRole('button', { name: 'Open Release dashboard' })).toBeVisible();
    await expect(tab.getByText('Created artifact')).toBeVisible();
    await expect(tab.getByRole('img', { name: `Thumbnail of ${TITLE}` })).toBeVisible({ timeout: 30_000 });
    await setPageSize(tab, 1280, 900);
    await expect(tab.getByRole('button', { name: 'Open Release dashboard' })).toBeVisible();

    // Closed, the card opens it again in this chat.
    await artifactTabs(shell).hover();
    await shell.getByTestId('editor-tab-close').first().click();
    await expect(artifactTabs(shell)).toHaveCount(0);
    await tab.getByRole('button', { name: 'Open Release dashboard' }).click();
    await expect(artifactTabs(shell)).toHaveCount(1);
    await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });

    // An update shows the compact card.
    stub.replies.push(call('Edit', { file_path: page, old_string: '>v1<', new_string: '>v2<' }), { chunks: ['Edited it.'] });
    await send(tab, 'Bump the heading');
    await expect(tab.getByText('Edited it.')).toBeVisible({ timeout: 60_000 });
    await awaitCheckedTurnEnd(tab);
    await expect(tab.getByText('Updated artifact')).toBeVisible();
    await expect(tab.getByRole('button', { name: 'Open Release dashboard v2', exact: true })).toBeVisible();

    const toolbarNames = async (): Promise<void> => {
      const toolbar = shell.getByRole('group', { name: 'Artifact toolbar' });
      // the title shows in the tab strip; the toolbar keeps it as a visually hidden heading
      await expect(toolbar.getByRole('heading', { level: 1, name: TITLE })).toBeAttached();
      await expect(toolbar.getByRole('button', { name: /^Host chat: / })).toBeVisible();
      await expect(toolbar.getByRole('button', { name: 'Reload', exact: true })).toBeVisible();
      await expect(toolbar.getByRole('button', { name: 'More actions' })).toBeVisible();
      await expect(shell.getByText('Sandboxed · network off')).toBeVisible();
    };
    await paneWidth(shell, tabStatus(shell), 390);
    await toolbarNames();
    await paneWidth(shell, tabStatus(shell), 1280);
    await toolbarNames();

    // The host chat crumb shows its chat; Reload rebuilds the page.
    await shell.getByRole('button', { name: /^Host chat: / }).click();
    const before = await loadedAt(app);
    await shell.getByRole('group', { name: 'Artifact toolbar' }).getByRole('button', { name: 'Reload', exact: true }).click();
    await expect.poll(() => loadedAt(app)).not.toBe(before);

    // More holds Copy path, which copies index.html's path on the chat's machine.
    await withClipboardLock(async (clipboard) => {
      await clipboard.writeText(app, '');
      await shell.getByRole('button', { name: 'More actions' }).click();
      const overlay = await readyOverlay(app);
      await overlay.getByRole('menuitem', { name: 'Copy path' }).click();
      await expect.poll(() => clipboard.readText(app)).toBe(page);
    });
  } finally {
    await stub.close();
  }
});

test('an action from a focused artifact page that shows something else moves keyboard focus once: Next Editor to the tab in the strip or the terminal, Quick Open to the file\'s editor, New Chat to its composer', async ({ foreground: _foreground, home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    useTestProfile(home);
    fs.writeFileSync(path.join(home.project, 'notes.ts'), 'export const notes = 1;\n');
    const { app } = await launch();
    const { tab, folder } = await chatWithSession(app, home);
    const shell = await shellPage(app);
    const TITLES = ['First page', 'Second page'] as const;
    const write = (title: string) => call('write', { path: path.join(folder, title.toLowerCase().replace(' ', '-'), 'index.html'), content: artifactPage(title) });
    stub.replies.push(write(TITLES[0]), write(TITLES[1]), { chunks: ['Made both.'] });
    await send(tab, 'Make two pages');
    await expect(tab.getByText('Made both.')).toBeVisible({ timeout: 60_000 });
    await awaitCheckedTurnEnd(tab);

    const strip = (title: string) => editorTab(shell, title);
    const urlOf = async (title: string): Promise<string> => (await artifactPageOf(app, title))!.url;
    // shown and ready, so main could move focus into the page at once
    const shows = async (title: string): Promise<void> => {
      await expect(strip(title)).toHaveAttribute('aria-selected', 'true');
      await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
      const url = await urlOf(title);
      await expect.poll(async () => (await windowViews(app)).filter((view) => view.visible && view.url.startsWith(ARTIFACT_SCHEME)).map((view) => view.url)).toEqual([url]);
    };
    // Three round trips after the action showed its result: a part focus main sent reaches the shell, the shell asks for the
    // page, and main answers.
    const settled = (): Promise<void> => shell.evaluate(async () => {
      for (let trip = 0; trip < 3; trip++) await window.damoclesShell!.getEditorState();
    });

    for (const title of TITLES) {
      await strip(title).click();
      await shows(title);
    }
    for (let switches = 0; switches < 6; switches++) {
      const [to, from] = switches % 2 === 0 ? TITLES : [TITLES[1], TITLES[0]];
      await shows(from!);
      await pressKeys(app, await urlOf(from!), 'Tab', ['control']);
      await expect(strip(to!)).toHaveAttribute('aria-selected', 'true');
      await settled();
      expect(await focusedPage(app), `switch ${switches}`).toBe('shell');
      await expect(strip(to!)).toBeFocused();
    }

    await strip(TITLES[1]).click();
    await shows(TITLES[1]);
    const overlay = await quickOpen(app, 'notes.ts', await urlOf(TITLES[1]));
    await expect(quickPick(overlay).getByTestId('quick-pick-item').first()).toContainText('notes.ts');
    await overlay.getByTestId('quick-pick-input').press('Enter');
    await editorShows(shell, 'export const notes = 1;');
    await settled();
    expect(await focusedPage(app)).toBe('shell');
    await expect(codeEditor(shell).locator(':focus')).toHaveCount(1);

    await openTerminal(app);
    await terminalPane(shell).getByTestId('terminal-tab').click({ button: 'right' });
    await menuItem(overlay, 'moveToEditor').click();
    const terminal = shell.getByTestId('terminal-editor-host').locator('.xterm-helper-textarea');
    await expect(terminal).toBeFocused();
    // the tab left of the terminal's: the page's, since the terminal opened right of the file
    await strip('notes.ts').click();
    await strip('notes.ts').getByTestId('editor-tab-close').click();
    await strip(TITLES[1]).click();
    await shows(TITLES[1]);
    await pressKeys(app, await urlOf(TITLES[1]), 'Tab', ['control']);
    await settled();
    expect(await focusedPage(app)).toBe('shell');
    await expect(terminal).toBeFocused();

    await strip(TITLES[1]).click();
    await shows(TITLES[1]);
    await pressKeys(app, await urlOf(TITLES[1]), 'N', [PRIMARY]);
    const opened = await nextChat(app, [tab]);
    await settled();
    await expect.poll(() => focusedPage(app)).toBe(opened.url());
  } finally {
    await stub.close();
  }
});

test('a hung page shows that it stopped responding and Reload recovers it; core-owned files, another chat\'s folder and the shell are refused even in YOLO, and an image arrives through ImportAsset', async ({ home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const { app } = await launch();
    const { tab, folder } = await chatWithSession(app, home);
    await writeDashboard(app, stub, tab, folder);
    const shell = await shellPage(app);

    // A click starts an endless loop, seen by its LOOPING line, since an executeJavaScript probe can reach the page's main thread
    // before the input does. Chromium's hang monitor reports nothing while DevTools (Playwright) is attached to the renderer,
    // so once the page is seen hung the test raises the 'unresponsive' Chromium raises after the user's next input.
    const hung = await onMainWindow(app, async ({ electron: { WebContentsView }, window }, [scheme, looping]) => {
      const view = window.contentView.children.find((child) => child instanceof WebContentsView && child.getVisible() && child.webContents.getURL().startsWith(scheme)) as Electron.WebContentsView;
      const seen = new Promise<string>((resolve) => {
        view.webContents.on('console-message', (event) => {
          if (event.message === looping) resolve('looping');
        });
      });
      view.webContents.sendInputEvent({ type: 'mouseDown', x: 50, y: 50, button: 'left', clickCount: 1 });
      view.webContents.sendInputEvent({ type: 'mouseUp', x: 50, y: 50, button: 'left', clickCount: 1 });
      // a bound for the failure message only: the line arrives within milliseconds of the click
      const answer = await Promise.race([seen, new Promise<string>((resolve) => setTimeout(() => resolve('no click reached the page'), 15_000))]);
      if (answer === 'looping') view.webContents.emit('unresponsive');
      return answer;
    }, [ARTIFACT_SCHEME, LOOPING] as const);
    expect(hung).toBe('looping');
    await expect(tabStatus(shell)).toHaveAttribute('data-status', 'stopped', { timeout: 60_000 });
    const status = shell.getByTestId('artifact-status');
    await expect(status.getByText('This page stopped responding')).toBeVisible();
    await status.getByRole('button', { name: 'Reload' }).click();
    await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
    await expect.poll(() => inArtifactView<string>(app, 'document.getElementById("heading")?.textContent ?? ""')).toBe('v1');

    // YOLO allows every tool, yet meta.json stays core's.
    await tab.getByTestId('composer-yolo').click();
    await expect(tab.getByTestId('composer-yolo')).toHaveAttribute('aria-pressed', 'true');
    const meta = path.join(folder, 'release-dashboard', 'meta.json');
    const metaBefore = fs.readFileSync(meta, 'utf8');
    stub.replies.push(call('write', { path: meta, content: '{}' }), { chunks: ['Tried meta.'] });
    await send(tab, 'Rewrite meta.json');
    await expect(tab.getByText('Tried meta.')).toBeVisible({ timeout: 60_000 });
    await awaitCheckedTurnEnd(tab);
    expect(lastToolResult(stub)).toContain('whose files Damocles writes');
    expect(fs.readFileSync(meta, 'utf8')).toBe(metaBefore);

    // Another chat's folder that holds no meta.json is refused.
    const other = path.join(path.dirname(folder), 'other-chat', 'notes', 'index.html');
    stub.replies.push(call('write', { path: other, content: PAGE('elsewhere') }), { chunks: ['Tried another chat.'] });
    await send(tab, 'Write into another chat');
    await expect(tab.getByText('Tried another chat.')).toBeVisible({ timeout: 60_000 });
    await awaitCheckedTurnEnd(tab);
    expect(lastToolResult(stub)).toContain("is in another chat's artifact folder");
    expect(fs.existsSync(other)).toBe(false);

    // An image reaches assets/ through ImportAsset, loaded with ToolSearch, and the run records it as a version; the shell's copy is refused.
    const page = path.join(folder, 'release-dashboard');
    const logo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-e2e-logo-')), 'logo.png');
    fs.writeFileSync(logo, PNG);
    try {
      stub.replies.push(call('ToolSearch', { tools: ['artifacts'] }), call('ImportAsset', { file: logo, artifact: 'release-dashboard' }), { chunks: ['Imported the logo.'] });
      await send(tab, 'Import the logo');
      await expect(tab.getByText('Imported the logo.')).toBeVisible({ timeout: 60_000 });
      await awaitCheckedTurnEnd(tab);
      expect(lastToolResult(stub)).toContain('to assets/logo.png of the artifact');
      expect(fs.readFileSync(path.join(page, 'assets', 'logo.png'))).toEqual(PNG);
      await expect.poll(() => versionsOnDisk(page), { timeout: 30_000 }).toEqual([1, 2]);
      expect(Object.keys(manifestTree(page, 2))).toEqual(['assets/logo.png', 'index.html']);

      const copied = path.join(page, 'assets', 'copied.png');
      stub.replies.push(call('bash', { command: `cp "${logo.replaceAll('\\', '/')}" "${copied.replaceAll('\\', '/')}"` }), { chunks: ['Tried the shell.'] });
      await send(tab, 'Copy it with the shell');
      await expect(tab.getByText('Tried the shell.')).toBeVisible({ timeout: 60_000 });
      await awaitCheckedTurnEnd(tab);
      expect(lastToolResult(stub)).toContain("Only Write and Edit write an artifact's page, and only Write, Edit, GenerateImage and ImportAsset its assets");
      expect(fs.existsSync(copied)).toBe(false);
    } finally {
      fs.rmSync(path.dirname(logo), { recursive: true, force: true });
    }
  } finally {
    await stub.close();
  }
});

test('the prompt lists the chat\'s artifact; turning artifacts off closes the tabs and refuses writes', async ({ home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const { app } = await launch();
    const { tab, folder } = await chatWithSession(app, home);
    await writeDashboard(app, stub, tab, folder);
    const shell = await shellPage(app);
    // The list section reaches the model once the chat has an artifact; the guidance section has been there from the start.
    await sendAndAwaitEcho(tab, 'next');
    const lastRequest = JSON.stringify(agentRequests(stub).at(-1)!.body);
    expect(lastRequest).toContain('<damocles_artifacts>');
    expect(lastRequest).toMatch(/<damocles_artifacts_list>[^<]*Release dashboard/);

    await applyUserSettings(app, home, { 'damocles.desktop.artifacts.enabled': false });
    await expect(artifactTabs(shell)).toHaveCount(0);
    await expect.poll(() => artifactViews(app)).toBe(0);

    const page = path.join(folder, 'second', 'index.html');
    stub.replies.push(call('write', { path: page, content: PAGE('off') }), { chunks: ['Tried while off.'] });
    await send(tab, 'Make another page');
    await expect(tab.getByText('Tried while off.')).toBeVisible({ timeout: 60_000 });
    await awaitCheckedTurnEnd(tab);
    expect(lastToolResult(stub)).toContain('Artifacts are turned off in Settings');
    expect(fs.existsSync(page)).toBe(false);
    await expect(artifactTabs(shell)).toHaveCount(0);
  } finally {
    await stub.close();
  }
});

test('a local chat\'s artifact tab persists across a restart and loads again', async ({ home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    let desktop = await launch();
    const { tab, folder } = await chatWithSession(desktop.app, home);
    await writeDashboard(desktop.app, stub, tab, folder);
    const chatId = path.basename(folder);
    await desktop.close();

    desktop = await launch();
    const app = desktop.app;
    await selectChatPage(app, await chatById(app, chatId));
    const shell = await shellPage(app);
    await expect(artifactTabs(shell)).toHaveCount(1);
    await artifactTabs(shell).click();
    await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
    await expect.poll(() => inArtifactView<string>(app, 'document.getElementById("heading")?.textContent ?? ""')).toBe('v1');
  } finally {
    await stub.close();
  }
});
