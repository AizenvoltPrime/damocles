import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { artifactMeta, artifactPage, tabStatus } from './support/artifacts';
import { activeChat, chatIdOf, expect, test } from './support/fixtures';
import { seedStubModel, writeUserSettings, type HermeticHome } from './support/hermetic';
import { startOpenAIStub, type OpenAIStub } from './support/openai-stub';
import { chooseMenuItem, menuItem, overlayMenu, readyOverlay } from './support/overlay';
import { overlayPage, pressKeys, selectedProjectKey, SHELL_URL, shellPage, shellState, viewFocused } from './support/shell';
import { openProjectChat } from './support/screenshots';
import { dragAndDrop, htmlDrag, type DragPoint } from './support/html-drag';
import { openTerminal, terminalPane, useTestProfile } from './support/terminal';
import { awaitTurnEnd, chatInput, clickMenu, postFromWebview, sendAndAwaitEcho, settledBox } from './support/ui';
import { initRepo } from './support/git';
import { openTool } from './support/dock';
import { scmSection } from './support/scm';
import { piSessionDir } from '../../src/core/pi-session/session-store/session-dir';
import {
  activeTab,
  activeTabTopRow,
  bufferText,
  codeEditor,
  conflictBar,
  diffEditor,
  DOCUMENT_END,
  DOCUMENT_START,
  editorPane,
  editorShows,
  editorState,
  editorTab,
  filesRow,
  focusFilesRow,
  lineEndings,
  openInEditor,
  quickOpen,
  saveWithKeyboard,
} from './support/editor';

const permissionPrompt = (tab: Page) => tab.getByRole('region', { name: 'Permission request' });

async function approve(tab: Page): Promise<void> {
  await expect(permissionPrompt(tab)).toBeVisible();
  await permissionPrompt(tab).getByRole('option', { name: 'Yes', exact: true }).click();
  await expect(permissionPrompt(tab)).toBeHidden();
}

async function send(tab: Page, text: string): Promise<void> {
  await chatInput(tab).fill(text);
  await chatInput(tab).press('Enter');
}

/** pi's session files for chats in `cwd` under an agent dir. */
function sessionFiles(agentDir: string, cwd: string): string[] {
  const dir = piSessionDir(cwd, agentDir);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl')).map((name) => path.join(dir, name)) : [];
}

async function withStub(home: HermeticHome, run: (stub: OpenAIStub) => Promise<void>): Promise<void> {
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    await run(stub);
  } finally {
    await stub.close();
  }
}

test('Ctrl+P opens src/a.ts, an edit and Ctrl+S save it, and the file keeps its CRLF line endings and its BOM', async ({ foreground: _foreground, home, launch }) => {
  const file = path.join(home.project, 'src', 'a.ts');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from('\uFEFFexport const a = 1;\r\nexport const b = 2;\r\n', 'utf8'));
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);

  const overlay = await quickOpen(app, 'a.ts');
  await expect(overlay.locator('[data-testid="quick-pick-item"]', { hasText: 'a.ts' }).first()).toBeVisible();
  await overlay.getByTestId('quick-pick-input').press('Enter');
  await expect(editorTab(shell, 'a.ts')).toHaveAttribute('aria-selected', 'true');
  await editorShows(shell, 'export const a = 1;');
  // Quick Open is a user action, so the editor takes keyboard focus and the keystrokes land in it.
  await expect.poll(() => viewFocused(app, shell)).toBe(true);
  await expect(codeEditor(shell).locator('.monaco-editor')).toHaveClass(/focused/);

  await shell.keyboard.press(DOCUMENT_END);
  await shell.keyboard.type('// edited');
  await expect(editorTab(shell, 'a.ts')).toHaveAttribute('data-dirty', 'true');
  await saveWithKeyboard(app);
  await expect.poll(() => fs.readFileSync(file, 'utf8')).toContain('// edited');
  await expect(editorTab(shell, 'a.ts')).not.toHaveAttribute('data-dirty', 'true');
  const bytes = fs.readFileSync(file);
  expect(lineEndings(bytes)).toEqual({ bom: true, crlf: 2, loneLf: 0 });
  expect(bytes.toString('utf8')).toBe('\uFEFFexport const a = 1;\r\nexport const b = 2;\r\n// edited');
});

test('text typed while Ctrl+S is being written keeps the tab dirty, and the next Ctrl+S writes it', async ({ foreground: _foreground, home, launch }) => {
  const file = path.join(home.project, 'src', 'held.ts');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'export const a = 1;\r\n');
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  // Main's in-place write of held.ts waits at its open until the test releases it, and reports when its handle closed.
  await app.evaluate((_electron, target) => {
    // Main's bundled code reads through original-fs (scripts/esbuild-original-fs.ts).
    const fs = (process.getBuiltinModule('original-fs') as typeof import('node:fs')).promises;
    const path = process.getBuiltinModule('node:path');
    const open = fs.open.bind(fs);
    const hold = globalThis as { __e2eHeld?: boolean; __e2eRelease?: () => void; __e2eClosed?: boolean };
    fs.open = async (opened, flags, mode) => {
      if (flags !== 'r+' || path.basename(String(opened)) !== target || hold.__e2eHeld) return open(opened, flags, mode);
      hold.__e2eHeld = true;
      await new Promise<void>((resolve) => { hold.__e2eRelease = resolve; });
      const handle = await open(opened, flags, mode);
      const close = handle.close.bind(handle);
      handle.close = async () => {
        await close();
        hold.__e2eClosed = true;
      };
      return handle;
    };
  }, 'held.ts');

  const overlay = await quickOpen(app, 'held.ts');
  await expect(overlay.locator('[data-testid="quick-pick-item"]', { hasText: 'held.ts' }).first()).toBeVisible();
  await overlay.getByTestId('quick-pick-input').press('Enter');
  await editorShows(shell, 'export const a = 1;');
  await expect.poll(() => viewFocused(app, shell)).toBe(true);
  const documentId = (await activeTab(app))!.documentId!;
  const mainText = (): Promise<string> => shell.evaluate(async (id) => {
    const content = await window.damoclesShell!.getDocument(id);
    return content.kind === 'text' ? content.text : '';
  }, documentId);

  await shell.keyboard.press(DOCUMENT_END);
  await shell.keyboard.type('// one');
  await saveWithKeyboard(app);
  await expect.poll(() => app.evaluate(() => (globalThis as { __e2eHeld?: boolean }).__e2eHeld === true)).toBe(true);
  await shell.keyboard.type(' two');
  await expect.poll(mainText).toContain('// one two');
  await app.evaluate(() => (globalThis as { __e2eRelease?: () => void }).__e2eRelease!());
  await expect.poll(() => app.evaluate(() => (globalThis as { __e2eClosed?: boolean }).__e2eClosed === true)).toBe(true);

  expect(fs.readFileSync(file, 'utf8')).toBe('export const a = 1;\r\n// one');
  expect((await activeTab(app))?.dirty).toBe(true);
  await expect(editorTab(shell, 'held.ts')).toHaveAttribute('data-dirty', 'true');
  await saveWithKeyboard(app);
  await expect.poll(() => fs.readFileSync(file, 'utf8')).toBe('export const a = 1;\r\n// one two');
  await expect(editorTab(shell, 'held.ts')).not.toHaveAttribute('data-dirty', 'true');
});

test('an agent edit reloads a clean buffer in place; over a dirty buffer it shows the conflict bar, Compare opens a diff tab, and Revert there closes it', async ({ home, launch }) => {
  await withStub(home, async (stub) => {
    const file = path.join(home.project, 'notes.ts');
    fs.writeFileSync(file, "export const v = 'one';\n");
    const { app } = await launch();
    const tab = await openProjectChat(app, home.project);
    const shell = await shellPage(app);
    const projectKey = await selectedProjectKey(app);
    expect(await openInEditor(app, { projectKey, relativePath: 'notes.ts' })).toMatchObject({ ok: true });
    await editorShows(shell, "'one'");

    // A clean buffer follows the agent's write: the watcher reloads it, with no conflict.
    stub.replies.push({ chunks: [], toolCalls: [{ name: 'Edit', arguments: { file_path: file, old_string: "'one'", new_string: "'two'" } }] });
    await send(tab, 'edit the notes');
    await approve(tab);
    await editorShows(shell, "'two'");
    await expect(conflictBar(shell)).toBeHidden();
    expect((await activeTab(app))?.dirty).toBe(false);

    // A dirty buffer keeps the user's text and shows the conflict bar instead.
    await codeEditor(shell).locator('.view-lines').click();
    await shell.keyboard.press(DOCUMENT_END);
    await shell.keyboard.type('// mine');
    await expect.poll(async () => (await activeTab(app))?.dirty).toBe(true);
    stub.replies.push({ chunks: [], toolCalls: [{ name: 'Edit', arguments: { file_path: file, old_string: "'two'", new_string: "'three'" } }] });
    await send(tab, 'edit them again');
    await approve(tab);
    await expect(conflictBar(shell)).toBeVisible();
    await editorShows(shell, '// mine');
    expect(fs.readFileSync(file, 'utf8')).toContain("'three'");
    await expect(conflictBar(shell)).toContainText('notes.ts changed on disk.');

    await conflictBar(shell).getByTestId('conflict-compare').click();
    await expect.poll(async () => (await activeTab(app))?.kind).toBe('diff');
    await expect(diffEditor(shell)).toHaveAttribute('data-monaco-ready', 'true');
    await expect(diffEditor(shell).locator('.editor.original .view-line', { hasText: "'three'" })).toBeVisible();
    await expect(diffEditor(shell).locator('.editor.modified .view-line', { hasText: '// mine' })).toBeVisible();
    // The diff's context menu is the overlay's too, without Format Document, which acts on a text tab.
    await diffEditor(shell).locator('.editor.modified .view-line', { hasText: '// mine' }).click({ button: 'right' });
    const overlay = await readyOverlay(app);
    await expect(overlayMenu(overlay)).toBeVisible();
    expect(await menuItemIds(overlay)).toEqual(expect.arrayContaining(['editor.action.revealDefinition', 'copy', 'commandPalette']));
    expect(await menuItemIds(overlay)).not.toContain('formatDocument');
    await expect(shell.locator('.context-view .monaco-menu')).toHaveCount(0);
    await overlay.keyboard.press('Escape');
    await expect(overlayMenu(overlay)).toBeHidden();

    // The Compare tab's bar names the file and offers only Revert and Overwrite; resolving closes the Compare tab and shows
    // the file's own tab (textFileSaveErrorHandler.ts).
    await expect(conflictBar(shell)).toContainText('notes.ts changed on disk.');
    await expect(conflictBar(shell).getByTestId('conflict-compare')).toHaveCount(0);
    await conflictBar(shell).getByTestId('conflict-revert').click();
    await expect.poll(async () => (await editorState(app)).tabs.map((editor) => editor.kind)).toEqual(['code']);
    await expect.poll(async () => (await activeTab(app))?.title).toBe('notes.ts');
    await expect(conflictBar(shell)).toBeHidden();
    await editorShows(shell, "'three'");
    expect((await activeTab(app))?.dirty).toBe(false);
  });
});

test('a tool card click opens its file in the pane and focuses it; an approval diff opens only in the chat overlay from Open diff', async ({ foreground: _foreground, home, launch }) => {
  await withStub(home, async (stub) => {
    const file = path.join(home.project, 'card.ts');
    fs.writeFileSync(file, "export const card = 'old';\n");
    const { app } = await launch();
    const tab = await openProjectChat(app, home.project);
    const shell = await shellPage(app);
    const tabsBefore = (await editorState(app)).tabs.length;

    stub.replies.push({ chunks: [], toolCalls: [{ name: 'Edit', arguments: { file_path: file, old_string: "'old'", new_string: "'new'" } }] });
    await send(tab, 'edit the card');
    await expect(permissionPrompt(tab)).toBeVisible();
    // The proposal waits for its card: no chat overlay, no pane tab, and the composer keeps focus.
    await expect(tab.getByTestId('editor-overlay')).toBeHidden();
    expect((await editorState(app)).tabs.length).toBe(tabsBefore);
    await expect(tab.getByRole('textbox', { name: 'Message Damocles' })).toBeFocused();
    await permissionPrompt(tab).getByRole('button', { name: 'Open diff' }).click();
    await expect(tab.getByTestId('editor-overlay')).toHaveAttribute('data-purpose', 'proposal');
    await expect(tab.getByTestId('editor-diff-view')).toHaveAttribute('data-monaco-ready', 'true');
    expect((await editorState(app)).tabs.length).toBe(tabsBefore);
    await tab.getByTestId('editor-overlay-close').click();
    await approve(tab);
    await expect.poll(() => fs.readFileSync(file, 'utf8')).toContain("'new'");

    await tab.getByTitle(file, { exact: true }).first().click();
    await expect(editorTab(shell, 'card.ts')).toHaveAttribute('aria-selected', 'true');
    await editorShows(shell, "'new'");
    await expect.poll(() => viewFocused(app, shell)).toBe(true);
    await expect(codeEditor(shell).locator('.monaco-editor')).toHaveClass(/focused/);
  });
});

test('the shell channel refuses a path outside every project', async ({ home, launch }) => {
  const outside = path.join(home.root, 'secret.txt');
  fs.writeFileSync(outside, 'secret');
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const projectKey = await selectedProjectKey(app);
  const before = (await editorState(app)).tabs.length;
  for (const relativePath of ['../../secret.txt', '../secret.txt', outside.replace(/\\/g, '/'), 'C:/Windows/win.ini']) {
    expect(await openInEditor(app, { projectKey, relativePath })).toEqual({ ok: false, reason: 'outside' });
  }
  expect((await editorState(app)).tabs.length).toBe(before);
});

test('a local chat\'s link to a file outside every project opens it editable and a save writes it, and Open chat log opens the conversation\'s .jsonl editable', async ({ foreground: _foreground, home, launch }) => {
  await withStub(home, async (stub) => {
    const outside = path.join(home.root, 'm2', 'mutate.sh');
    fs.mkdirSync(path.dirname(outside), { recursive: true });
    fs.writeFileSync(outside, 'echo one\n');
    const { app } = await launch();
    const tab = await openProjectChat(app, home.project);
    const shell = await shellPage(app);

    await postFromWebview(tab, { type: 'openFile', filePath: outside });
    await expect(editorTab(shell, 'mutate.sh')).toHaveAttribute('aria-selected', 'true');
    await expect.poll(async () => activeTab(app)).toMatchObject({ kind: 'code', readOnly: false, displayPath: fs.realpathSync.native(outside) });
    await editorShows(shell, 'echo one');
    await codeEditor(shell).locator('.view-line').first().click();
    await shell.keyboard.press(DOCUMENT_END);
    await shell.keyboard.type('echo two');
    await saveWithKeyboard(app);
    await expect.poll(() => fs.readFileSync(outside, 'utf8')).toBe('echo one\necho two');
    await expect.poll(async () => (await activeTab(app))?.dirty).toBe(false);

    // a turn writes the conversation's session file; the reply is fixed, since the active tab's context joins the echoed prompt
    stub.replies.push({ chunks: ['Logged.'] });
    await send(tab, 'hello');
    await expect(tab.getByText('Logged.', { exact: true })).toBeVisible();
    await awaitTurnEnd(tab);
    let sessionLog: string | undefined;
    await expect.poll(() => (sessionLog = sessionFiles(home.agentDir, home.project)[0])).toBeDefined();
    await postFromWebview(tab, { type: 'openSessionLog' });
    await expect(editorTab(shell, path.basename(sessionLog!))).toHaveAttribute('aria-selected', 'true');
    await expect.poll(async () => activeTab(app)).toMatchObject({ kind: 'code', readOnly: false, displayPath: fs.realpathSync.native(sessionLog!) });
    await editorShows(shell, '"type":"session"');
  });
});

test('a PNG opens as an image preview and a binary file as "not displayed" with Reveal in File Explorer', async ({ home, launch }) => {
  // A 1x1 transparent PNG.
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  fs.writeFileSync(path.join(home.project, 'pixel.png'), png);
  fs.writeFileSync(path.join(home.project, 'blob.bin'), Buffer.from([0, 1, 2, 3, 0, 255, 254, 0, 7, 0]));
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  const projectKey = await selectedProjectKey(app);

  expect(await openInEditor(app, { projectKey, relativePath: 'pixel.png' })).toMatchObject({ ok: true });
  const image = shell.getByTestId('image-preview').locator('img');
  await expect(image).toBeVisible();
  expect(await image.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
  expect(await image.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBe(1);

  expect(await openInEditor(app, { projectKey, relativePath: 'blob.bin' })).toMatchObject({ ok: true });
  const notDisplayed = shell.getByTestId('editor-not-displayed');
  await expect(notDisplayed).toContainText('This file is not displayed');
  await expect(notDisplayed).toContainText('It is a binary file.');
  await expect(notDisplayed.getByTestId('editor-reveal')).toBeVisible();
  await expect(editorPane(shell).getByTestId('code-editor')).toHaveCount(0);
});

test('a file past 10 MiB shows the notice with Open Anyway, which opens it in the editor, and one past 64 MiB offers none', async ({ home, launch }) => {
  // 11 MiB of 64-byte lines
  fs.writeFileSync(path.join(home.project, 'big.log'), `${'x'.repeat(63)}\n`.repeat(11 * 16 * 1024));
  // 65 MiB by extending an empty file, never read
  const huge = path.join(home.project, 'huge.log');
  fs.writeFileSync(huge, '');
  fs.truncateSync(huge, 65 * 1024 * 1024);
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  const projectKey = await selectedProjectKey(app);
  const notice = shell.getByTestId('editor-not-displayed');

  expect(await openInEditor(app, { projectKey, relativePath: 'huge.log' })).toMatchObject({ ok: true });
  await expect(notice).toContainText('It is over the editor\'s 64 MB limit.');
  await expect(notice.getByTestId('editor-reveal')).toBeVisible();
  await expect(notice.getByTestId('editor-open-anyway')).toHaveCount(0);

  expect(await openInEditor(app, { projectKey, relativePath: 'big.log' })).toMatchObject({ ok: true });
  await expect(notice).toContainText('It is too large to open in the editor.');
  await notice.getByTestId('editor-open-anyway').click();
  await editorShows(shell, 'x'.repeat(63));
  await expect(codeEditor(shell).locator(':focus')).toHaveCount(1);
  await expect(editorTab(shell, 'big.log')).toHaveAttribute('aria-selected', 'true');
  await expect(editorTab(shell, 'big.log')).not.toHaveAttribute('data-dirty', 'true');
  await expect(notice).toHaveCount(0);
});

test('a code tab keeps its caret and scroll position while an image tab shows in its place', async ({ foreground: _foreground, home, launch }) => {
  fs.writeFileSync(path.join(home.project, 'long.ts'), Array.from({ length: 900 }, (_, i) => `export const line${i + 1} = ${i + 1};\n`).join(''));
  fs.writeFileSync(path.join(home.project, 'pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'));
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  const projectKey = await selectedProjectKey(app);
  // The caret's line number, and the first line number in view, which says where the editor is scrolled to.
  const position = (): Promise<{ caret: string; top: string }> => codeEditor(shell).evaluate((editor) => {
    const numbers = [...editor.querySelectorAll<HTMLElement>('.line-numbers')].sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    const box = editor.getBoundingClientRect();
    return {
      caret: editor.querySelector('.line-numbers.active-line-number')?.textContent ?? '',
      top: numbers.find((number) => number.getBoundingClientRect().top >= box.top)?.textContent ?? '',
    };
  });

  expect(await openInEditor(app, { projectKey, relativePath: 'long.ts', line: 500 })).toMatchObject({ ok: true });
  await editorShows(shell, 'export const line500 = 500;');
  await expect.poll(async () => (await position()).caret).toBe('500');
  const before = await position();
  expect(Number(before.top)).toBeGreaterThan(400);

  expect(await openInEditor(app, { projectKey, relativePath: 'pixel.png' })).toMatchObject({ ok: true });
  await expect(shell.getByTestId('image-preview').locator('img')).toBeVisible();
  await expect(codeEditor(shell)).toHaveCount(0);

  await editorTab(shell, 'long.ts').click();
  await editorShows(shell, 'export const line500 = 500;');
  await expect.poll(position).toEqual(before);
});

test('the markdown preview renders the source tab\'s unsaved text, and follows the buffer while it shows', async ({ foreground: _foreground, home, launch }) => {
  const notes = path.join(home.project, 'NOTES.md');
  fs.writeFileSync(notes, '# Notes\n');
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  const projectKey = await selectedProjectKey(app);
  const preview = shell.getByTestId('markdown-preview');
  const sourceTab = shell.locator('[data-testid="editor-tab"][data-kind="code"]', { hasText: 'NOTES.md' });

  expect(await openInEditor(app, { projectKey, relativePath: 'NOTES.md', as: 'source' })).toMatchObject({ ok: true });
  await editorShows(shell, '# Notes');
  await expect(codeEditor(shell).locator('.monaco-editor')).toHaveClass(/focused/);
  await shell.keyboard.press(DOCUMENT_END);
  await shell.keyboard.type('## Typed');
  await expect(sourceTab).toHaveAttribute('data-dirty', 'true');

  expect(await openInEditor(app, { projectKey, relativePath: 'NOTES.md', as: 'preview' })).toMatchObject({ ok: true });
  await expect(preview.locator('h2')).toHaveText('Typed');

  // Saved, the buffer reloads in place when the file changes on disk, and the preview showing it follows.
  await sourceTab.click();
  await saveWithKeyboard(app);
  await expect(sourceTab).not.toHaveAttribute('data-dirty', 'true');
  expect(await openInEditor(app, { projectKey, relativePath: 'NOTES.md', as: 'preview' })).toMatchObject({ ok: true });
  await expect(preview.locator('h2')).toHaveText('Typed');
  fs.writeFileSync(notes, '# Notes\n\n## From disk\n');
  await expect(preview.locator('h2')).toHaveText('From disk');
});

test('a dirty buffer survives quit and relaunch with "Reopen where I left off" on; with it off, quit asks to save', async ({ home, launch }) => {
  const file = path.join(home.project, 'draft.ts');
  fs.writeFileSync(file, 'export const draft = 1;\n');
  {
    const { app, close } = await launch();
    await openProjectChat(app, home.project);
    const shell = await shellPage(app);
    const projectKey = await selectedProjectKey(app);
    expect(await openInEditor(app, { projectKey, relativePath: 'draft.ts' })).toMatchObject({ ok: true });
    await editorShows(shell, 'draft = 1');
    await shell.keyboard.press(DOCUMENT_END);
    await shell.keyboard.type('// unsaved');
    await expect.poll(async () => (await activeTab(app))?.dirty).toBe(true);
    await close();
  }
  expect(fs.readFileSync(file, 'utf8')).not.toContain('// unsaved');
  {
    const { app, close } = await launch();
    const shell = await shellPage(app);
    await expect(editorTab(shell, 'draft.ts')).toHaveAttribute('data-dirty', 'true');
    await editorTab(shell, 'draft.ts').click();
    await editorShows(shell, '// unsaved');
    await close();
  }

  writeUserSettings(home, { 'damocles.desktop.restoreLayout': false });
  const { app, close } = await launch();
  // the project is listed since the first launch, so the launch's empty chat is the one Add Project would reuse
  await expect(chatInput(await activeChat(app))).toBeVisible();
  const shell = await shellPage(app);
  const projectKey = await selectedProjectKey(app);
  expect((await shellState(app)).projects.find((project) => project.key === projectKey)?.fsPath).toBe(home.project);
  expect(await openInEditor(app, { projectKey, relativePath: 'draft.ts' })).toMatchObject({ ok: true });
  await editorShows(shell, 'draft = 1');
  await shell.keyboard.press(DOCUMENT_END);
  await shell.keyboard.type('// ask');
  await expect.poll(async () => (await activeTab(app))?.dirty).toBe(true);
  const overlay = await overlayPage(app);
  const quitting = close();
  const dialog = overlay.getByRole('alertdialog');
  await expect(dialog).toContainText('draft.ts');
  // Only Save and Don't Save: Escape and the scrim cancel.
  expect((await dialog.getByRole('button').allTextContents()).map((label) => label.trim())).toEqual(['Save', "Don't Save"]);
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await quitting;
  expect(fs.readFileSync(file, 'utf8')).toContain('// ask');
});

for (const changed of ['before the quit', 'while the app was closed'] as const) {
  test(`unsaved text of a file changed on disk ${changed} comes back after a relaunch with the conflict bar, Save leaves the other version, and Overwrite asks first`, async ({ foreground: _foreground, home, launch }) => {
    const file = path.join(home.project, 'draft.ts');
    const theirs = 'export const draft = 2;\n';
    fs.writeFileSync(file, 'export const draft = 1;\n');
    {
      const { app, close } = await launch();
      await openProjectChat(app, home.project);
      const shell = await shellPage(app);
      const projectKey = await selectedProjectKey(app);
      expect(await openInEditor(app, { projectKey, relativePath: 'draft.ts' })).toMatchObject({ ok: true });
      await editorShows(shell, 'draft = 1');
      await codeEditor(shell).locator('.view-lines').click();
      await shell.keyboard.press(DOCUMENT_END);
      await shell.keyboard.type('// unsaved');
      await expect.poll(async () => (await activeTab(app))?.dirty).toBe(true);
      if (changed === 'before the quit') {
        fs.writeFileSync(file, theirs);
        await expect(conflictBar(shell)).toBeVisible();
      }
      await close();
    }
    fs.writeFileSync(file, theirs);

    const { app } = await launch();
    const shell = await shellPage(app);
    const tab = editorTab(shell, 'draft.ts');
    await expect(tab).toHaveAttribute('data-dirty', 'true');
    await tab.click();
    await editorShows(shell, '// unsaved');
    await expect(conflictBar(shell)).toContainText('draft.ts changed on disk.');

    await codeEditor(shell).locator('.view-lines').click();
    await saveWithKeyboard(app);
    // main's own answer to a save, since the refused Ctrl+S changes nothing the page shows
    const documentId = (await activeTab(app))!.documentId!;
    expect(await shell.evaluate(async (id) => {
      const content = await window.damoclesShell!.getDocument(id);
      if (content.kind !== 'text') throw new Error(`${id} shows no text`);
      return window.damoclesShell!.saveDocument({ documentId: id, version: content.version, text: content.text });
    }, documentId)).toEqual({ ok: false, reason: 'conflict' });
    expect(fs.readFileSync(file, 'utf8')).toBe(theirs);
    await expect(conflictBar(shell)).toBeVisible();

    const overlay = await overlayPage(app);
    await conflictBar(shell).getByTestId('conflict-overwrite').click();
    const dialog = overlay.getByRole('alertdialog');
    await expect(dialog).toContainText('Overwrite draft.ts?');
    expect(fs.readFileSync(file, 'utf8')).toBe(theirs);
    await dialog.getByRole('button', { name: 'Overwrite', exact: true }).click();
    await expect.poll(() => fs.readFileSync(file, 'utf8')).toBe('export const draft = 1;\n// unsaved');
    await expect(conflictBar(shell)).toBeHidden();
    await expect(tab).not.toHaveAttribute('data-dirty', 'true');
  });
}

test('the unsaved text of a file deleted on disk comes back after a relaunch in a dirty Deleted tab, and Save recreates the file', async ({ foreground: _foreground, home, launch }) => {
  const file = path.join(home.project, 'src', 'gone.ts');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'export const gone = 1;\n');
  {
    const { app, close } = await launch();
    await openProjectChat(app, home.project);
    const shell = await shellPage(app);
    const projectKey = await selectedProjectKey(app);
    expect(await openInEditor(app, { projectKey, relativePath: 'src/gone.ts' })).toMatchObject({ ok: true });
    await editorShows(shell, 'gone = 1');
    await shell.keyboard.press(DOCUMENT_END);
    await shell.keyboard.type('// unsaved');
    await expect.poll(async () => (await activeTab(app))?.dirty).toBe(true);
    // The folder goes too, so the save has to recreate it.
    fs.rmSync(path.dirname(file), { recursive: true });
    await expect(editorTab(shell, 'gone.ts')).toHaveAttribute('data-deleted', 'true');
    await close();
  }
  expect(fs.existsSync(file)).toBe(false);
  const { app, close } = await launch();
  const shell = await shellPage(app);
  const tab = editorTab(shell, 'gone.ts');
  await expect(tab).toHaveAttribute('data-deleted', 'true');
  await expect(tab).toHaveAttribute('data-dirty', 'true');
  await tab.click();
  await editorShows(shell, '// unsaved');
  await codeEditor(shell).locator('.view-lines').click();
  await saveWithKeyboard(app);
  await expect.poll(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8')).toContain('// unsaved');
  await expect(tab).not.toHaveAttribute('data-deleted');
  await expect(tab).not.toHaveAttribute('data-dirty', 'true');
  await close();
});

const HOOKS = { env: { DAMOCLES_E2E_HOOKS: '1' } };

test('an agent openFile and a showDiff without approvalId open pane tabs without taking focus: text typed in the composer stays there', async ({ foreground: _foreground, home, launch }) => {
  const file = path.join(home.project, 'agent.ts');
  fs.writeFileSync(file, "export const agent = 'disk';\n");
  const { app } = await launch(HOOKS);
  const tab = await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  const composer = tab.getByRole('textbox', { name: 'Message Damocles' });
  await composer.click();
  await tab.keyboard.type('typing while ');

  await app.evaluate(async (_electron, target) => {
    const hooks = (globalThis as unknown as { __damoclesE2e: { editor: { openFile(path: string, options: object): Promise<void> } } }).__damoclesE2e;
    await hooks.editor.openFile(target, { preserveFocus: true, line: 1 });
  }, file);
  await expect(editorTab(shell, 'agent.ts')).toHaveAttribute('aria-selected', 'true');
  await editorShows(shell, "'disk'");
  await tab.keyboard.type('the agent opens ');

  await app.evaluate(async (_electron, target) => {
    const hooks = (globalThis as unknown as { __damoclesE2e: { editor: { showDiff(request: object): Promise<unknown> } } }).__damoclesE2e;
    await hooks.editor.showDiff({ title: (name: string) => ({ message: '{0} (changes)', args: [name] }), filePath: target, left: { name: 'agent.ts', content: "export const agent = 'before';\n" }, right: { path: target }, purpose: 'checkpoint', preserveFocus: true });
  }, file);
  await expect.poll(async () => (await activeTab(app))?.kind).toBe('diff');
  await expect(diffEditor(shell)).toHaveAttribute('data-monaco-ready', 'true');
  await tab.keyboard.type('files');

  await expect(composer).toBeFocused();
  await expect(composer).toHaveValue('typing while the agent opens files');
  expect(await viewFocused(app, shell)).toBe(false);
});

test('a diff tab of the agent\'s takes its file\'s new name and path after a Files rename, and its snapshot side keeps its text', async ({ home, launch }) => {
  fs.mkdirSync(path.join(home.project, 'src'), { recursive: true });
  const file = path.join(home.project, 'src', 'agent.ts');
  fs.writeFileSync(file, "export const agent = 'disk';\n");
  const { app } = await launch(HOOKS);
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await app.evaluate(async (_electron, target) => {
    const hooks = (globalThis as unknown as { __damoclesE2e: { editor: { showDiff(request: object): Promise<unknown> } } }).__damoclesE2e;
    await hooks.editor.showDiff({ title: (name: string) => ({ message: '{0} (At checkpoint ↔ Current)', args: [name] }), filePath: target, left: { name: 'cp-agent.ts', content: "export const agent = 'checkpoint';\n" }, right: { path: target }, purpose: 'checkpoint', preserveFocus: true });
  }, file);
  await expect(editorTab(shell, 'agent.ts (At checkpoint ↔ Current)')).toBeVisible();
  await expect(diffEditor(shell)).toHaveAttribute('data-monaco-ready', 'true');

  // Files reveals the active diff tab's file.
  await expect(filesRow(shell, 'src/agent.ts')).toBeVisible();
  await focusFilesRow(shell, 'src/agent.ts');
  await shell.keyboard.press('F2');
  await shell.getByTestId('files-edit-input').fill('renamed.ts');
  await shell.getByTestId('files-edit-input').press('Enter');
  const renamed = path.join(home.project, 'src', 'renamed.ts');
  await expect.poll(() => fs.existsSync(renamed)).toBe(true);
  await expect.poll(async () => (await activeTab(app))?.title).toBe('renamed.ts (At checkpoint ↔ Current)');
  expect(await activeTab(app)).toMatchObject({ kind: 'diff', relativePath: 'src/renamed.ts', displayPath: renamed });
  await expect(editorTab(shell, 'renamed.ts (At checkpoint ↔ Current)')).toHaveAttribute('title', renamed);
  await expect(diffEditor(shell).locator('.editor.original .view-line', { hasText: "'checkpoint'" })).toBeVisible();
  await expect(diffEditor(shell).locator('.editor.modified .view-line', { hasText: "'disk'" })).toBeVisible();
});

test('Show Log opens the app log as a read-only tab that follows its end until the reader scrolls up', async ({ home, launch }) => {
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.getMenuItemById('damocles.showLog')!.click());
  await expect.poll(async () => (await activeTab(app))?.kind).toBe('log');
  const tab = (await activeTab(app))!;
  expect(tab).toMatchObject({ readOnly: true, readOnlyReason: 'log' });
  await expect(codeEditor(shell)).toHaveAttribute('data-monaco-ready', 'true');
  await expect(shell.getByTestId('editor-read-only')).toBeVisible();
  // Typing in a read-only log changes nothing. The click targets the editor, not .view-lines: that layer is as large as the
  // whole log, so its centre can sit outside the pane.
  await codeEditor(shell).click();
  await shell.keyboard.type('zzz-typed');
  await expect(codeEditor(shell).locator('.view-line', { hasText: 'zzz-typed' })).toHaveCount(0);
  // Its context menu has nothing that edits.
  await codeEditor(shell).click({ button: 'right' });
  const overlay = await readyOverlay(app);
  await expect.poll(() => menuItemIds(overlay)).toEqual(['copy', 'commandPalette']);
});

async function menuItemIds(overlay: Page): Promise<string[]> {
  return overlayMenu(overlay).locator('[data-menu-item]').evaluateAll((items) => items.map((item) => item.getAttribute('data-item-id') ?? ''));
}

test("a right click in a .ts file opens VS Code's editor context menu in the overlay, and its items act on the buffer", async ({ clipboard, home, launch }) => {
  const file = path.join(home.project, 'a.ts');
  fs.writeFileSync(file, 'const value=1\nconsole.log(value)\n');
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  expect(await openInEditor(app, { projectKey: await selectedProjectKey(app), relativePath: 'a.ts' })).toMatchObject({ ok: true });
  await editorShows(shell, 'const value=1');
  await expect(codeEditor(shell).locator('.monaco-editor')).toHaveClass(/focused/);
  const token = (text: string): Locator => codeEditor(shell).locator('.view-line span span').filter({ hasText: new RegExp(`^${text}$`) }).first();
  const overlay = await readyOverlay(app);

  await token('value').click({ button: 'right' });
  await expect(overlayMenu(overlay)).toBeVisible();
  // The TypeScript service's go-to commands, the edits, the clipboard and the palette; Monaco draws no menu of its own.
  expect(await menuItemIds(overlay)).toEqual(['editor.action.revealDefinition', 'editor.action.goToReferences', 'editor.action.rename', 'editor.action.changeAll', 'formatDocument', 'cut', 'copy', 'paste', 'commandPalette']);
  await expect(menuItem(overlay, 'editor.action.revealDefinition')).toContainText('F12');
  await expect(shell.locator('.context-view .monaco-menu')).toHaveCount(0);
  await chooseMenuItem(app, 'editor.action.changeAll');
  await expect(codeEditor(shell).locator('.cursors-layer .cursor')).toHaveCount(2);
  await shell.keyboard.type('count');
  await expect.poll(() => bufferText(shell)).toBe('const count=1\nconsole.log(count)\n');

  await token('count').first().click({ button: 'right' });
  await chooseMenuItem(app, 'formatDocument');
  await expect.poll(() => bufferText(shell)).toBe('const count = 1\nconsole.log(count)\n');

  // Cut the first line through the menu, then paste it at the end from the keyboard's Shift+F10.
  await shell.keyboard.press(DOCUMENT_START);
  await shell.keyboard.press('Shift+End');
  await token('const').click({ button: 'right' });
  await chooseMenuItem(app, 'cut');
  await expect.poll(() => bufferText(shell)).toBe('\nconsole.log(count)\n');
  expect(await clipboard.readText(app)).toBe('const count = 1');
  await shell.keyboard.press(DOCUMENT_END);
  // Main's own key event, which main sees as the user's: Playwright's keys skip before-input-event, so its menu would lose Paste.
  await pressKeys(app, '/shell/', 'F10', ['shift']);
  await chooseMenuItem(app, 'paste');
  await expect.poll(() => bufferText(shell)).toBe('\nconsole.log(count)\nconst count = 1');
  expect(fs.readFileSync(file, 'utf8')).toBe('const value=1\nconsole.log(value)\n');
});

test("an overflowing tab strip scrolls under VS Code's overlay slider, and the active tab's bar stays on that tab through scrolling and closing", async ({ foreground: _foreground, home, launch }) => {
  const names = Array.from({ length: 9 }, (_, i) => `module_number_${i + 1}.ts`);
  for (const name of names) fs.writeFileSync(path.join(home.project, name), `export const n = '${name}';${'\n'}`);
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  const projectKey = await selectedProjectKey(app);
  for (const name of names) expect(await openInEditor(app, { projectKey, relativePath: name })).toMatchObject({ ok: true });
  const strip = shell.getByTestId('editor-tabs');
  await expect.poll(() => strip.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  // VS Code's slider overlays the strip's bottom edge: no native scrollbar takes height, and at rest the slider is hidden.
  expect(await strip.evaluate((element) => (element as HTMLElement).offsetHeight - element.clientHeight)).toBe(0);
  const scrollbar = shell.getByTestId('editor-tab-scrollbar');
  await shell.mouse.move(5, 5);
  await expect(scrollbar).not.toHaveClass(/d-overflow-scrollbar-shown/);
  await strip.hover();
  await expect(scrollbar).toHaveClass(/d-overflow-scrollbar-shown/);
  expect(await scrollbar.evaluate((element) => element.getBoundingClientRect().height)).toBe(3);

  // A vertical wheel scrolls the strip sideways, and dragging the slider scrolls it too.
  await strip.evaluate((element) => { element.scrollLeft = 0; });
  await shell.mouse.wheel(0, 120);
  await expect.poll(() => strip.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  await strip.evaluate((element) => { element.scrollLeft = 0; });
  const slider = (await scrollbar.locator('.d-overflow-slider').boundingBox())!;
  await shell.mouse.move(slider.x + slider.width / 2, slider.y + 1);
  await shell.mouse.down();
  await shell.mouse.move(slider.x + slider.width / 2 + 80, slider.y + 1, { steps: 4 });
  await shell.mouse.up();
  await expect.poll(() => strip.evaluate((element) => element.scrollLeft)).toBeGreaterThan(80);

  /** How far the bar's box is from the active tab's left, right (separator excluded) and top edges, in px; 0 is on the tab exactly. */
  async function barOffset(): Promise<number> {
    return shell.evaluate(() => {
      const active = document.querySelector<HTMLElement>('[data-editor-tab][aria-selected="true"]:not(.editor-tab-leave-active)')!;
      // The tab's own box without its right-hand separator, which belongs between tabs.
      const outer = active.getBoundingClientRect();
      const tab = { left: outer.left, right: outer.right - Number.parseFloat(getComputedStyle(active).borderRightWidth), top: outer.top };
      const pieces = [...document.querySelectorAll('[data-testid="editor-tab-indicator"] > span')]
        .map((piece) => piece.getBoundingClientRect())
        .filter((rect) => rect.width > 0);
      if (pieces.length === 0) return Infinity;
      const left = Math.min(...pieces.map((piece) => piece.left));
      const right = Math.max(...pieces.map((piece) => piece.right));
      const top = Math.min(...pieces.map((piece) => piece.top));
      return Math.max(Math.abs(left - tab.left), Math.abs(right - tab.right), Math.abs(top - tab.top));
    });
  }
  /**
   * The bar as painted: one run of accent pixels across the tab's top row, starting at the tab's left edge, and ending right
   * before the tab's separator, which keeps the border colour; nothing to either side is tinted.
   */
  async function barPaintsOnTab(): Promise<string> {
    // The overflow fade masks the strip's ends and a clipped tab hides part of its bar, so the tab is read whole and unmasked.
    await strip.evaluate((element) => {
      element.style.maskImage = 'none';
      element.querySelector('[aria-selected="true"]')!.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    const near = (a: readonly number[], b: readonly number[]): boolean => a.every((value, i) => Math.abs(value - b[i]!) <= 6);
    const { row, start, left, right, accent, border } = await activeTabTopRow(app);
    const lit = row.map((pixel) => near(pixel, accent));
    const first = lit.indexOf(true);
    const last = lit.lastIndexOf(true);
    if (first < 0 || lit.slice(first, last + 1).includes(false)) return `no single accent run: ${lit.map((on) => (on ? 1 : 0)).join('')} ${JSON.stringify(row.filter((_, i) => i > first && i < last && !lit[i]).slice(0, 3))}`;
    const separator = row[last + 1]!;
    if (!near(separator, border)) return `separator ${separator.join(',')} is not the border ${border.join(',')}; run ${start + first}..${start + last}, tab ${left}..${right}, row ${JSON.stringify(row.slice(Math.max(0,last-2), last+4))}`;
    if (Math.abs(start + first - left) > 1 || Math.abs(start + last + 2 - right) > 1) return `run ${start + first}..${start + last} against the tab ${left}..${right}`;
    return 'ok';
  }
  const settle = (): Promise<void> => shell.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined))).then(() => undefined));

  await editorTab(shell, 'module_number_4.ts').click();
  await settle();
  await expect.poll(barOffset).toBeLessThanOrEqual(0.5);
  await expect.poll(barPaintsOnTab).toBe('ok');
  // Scrolled away, the active tab and its bar are clipped together.
  await strip.evaluate((element) => { element.scrollLeft = element.scrollWidth; });
  await settle();
  await expect.poll(barOffset).toBeLessThanOrEqual(0.5);
  // Scrolled so the active tab sits mid-strip, with a fractional scroll offset.
  await strip.evaluate((element) => {
    const active = element.querySelector<HTMLElement>('[aria-selected="true"]')!;
    element.scrollLeft = active.offsetLeft - (element.clientWidth - active.offsetWidth) / 2 + 0.4;
  });
  await expect.poll(barOffset).toBeLessThanOrEqual(0.5);
  await expect.poll(barPaintsOnTab).toBe('ok');
  await editorTab(shell, 'module_number_3.ts').getByTestId('editor-tab-close').click({ force: true });
  await settle();
  await expect.poll(barOffset).toBeLessThanOrEqual(0.5);
  await expect.poll(barPaintsOnTab).toBe('ok');
  // Both ends round the same way at a fractional scale too.
  await app.evaluate(({ webContents }, url) => webContents.getAllWebContents().find((contents) => contents.getURL() === url)!.setZoomFactor(1.25), SHELL_URL);
  await settle();
  // Edges snap to device px, so the box may differ from the unsnapped tab box by less than one device pixel (0.8 CSS px).
  await expect.poll(barOffset).toBeLessThan(0.8);
  await expect.poll(barPaintsOnTab).toBe('ok');
});

const tabTitles = async (app: ElectronApplication): Promise<string[]> => (await editorState(app)).tabs.map((tab) => tab.title);

async function tabPoint(tab: Locator, fractionX: number): Promise<DragPoint> {
  const box = (await tab.boundingBox())!;
  return { x: box.x + box.width * fractionX, y: box.y + box.height / 2 };
}

const REORDER_FILES = ['one.ts', 'two.ts', 'three.ts'];

async function openReorderFiles(app: ElectronApplication, home: HermeticHome): Promise<Page> {
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  const projectKey = await selectedProjectKey(app);
  for (const name of REORDER_FILES) expect(await openInEditor(app, { projectKey, relativePath: name })).toMatchObject({ ok: true });
  await expect.poll(() => tabTitles(app)).toEqual(REORDER_FILES);
  return shell;
}

test('a tab dragged along the strip lifts out of its slot, its neighbours slide aside to open its gap, it lands there, and the move is announced', async ({ foreground: _foreground, home, launch }) => {
  for (const name of REORDER_FILES) fs.writeFileSync(path.join(home.project, name), `export const n = '${name}';\n`);
  const { app } = await launch();
  const shell = await openReorderFiles(app, home);
  const one = await settledBox(editorTab(shell, 'one.ts'));
  const three = await settledBox(editorTab(shell, 'three.ts'));
  // the points are taken before the drag, as the slide moves the tabs from under them
  const ownPlace = await tabPoint(editorTab(shell, 'three.ts'), 0.3);
  const beforeOne = await tabPoint(editorTab(shell, 'one.ts'), 0.3);
  await htmlDrag(app, shell, { element: editorTab(shell, 'three.ts'), x: 30 }, async (drag) => {
    // over its own place a drop would move nothing: its slot closes and nothing else moves
    await drag.over(ownPlace);
    await expect(editorTab(shell, 'three.ts')).toHaveAttribute('data-lifted', 'true');
    expect((await settledBox(editorTab(shell, 'one.ts'))).x).toBeCloseTo(one.x, 0);
    await drag.over(beforeOne);
    // one.ts slides right by three.ts's width
    await expect.poll(async () => Math.round((await settledBox(editorTab(shell, 'one.ts'))).x - one.x)).toBe(Math.round(three.width));
    // nothing moves in main's order before it publishes one
    expect(await tabTitles(app)).toEqual(REORDER_FILES);
    await drag.drop(beforeOne);
  });
  await expect.poll(() => tabTitles(app)).toEqual(['three.ts', 'one.ts', 'two.ts']);
  await expect(shell.getByTestId('editor-tab')).toHaveText([/three\.ts/, /one\.ts/, /two\.ts/]);
  await expect(editorTab(shell, 'three.ts')).not.toHaveAttribute('data-lifted');
  expect(Math.round((await settledBox(editorTab(shell, 'three.ts'))).x)).toBe(Math.round(one.x));
  await expect(shell.getByTestId('editor-tab-announcement')).toHaveText('three.ts moved to position 1 of 3');
});

const ARTIFACT_NAME = 'order-board';
const ARTIFACT_TITLE = 'Order board';
// The editor's tabs by title, a terminal's as its kind, since its title is its profile's.
const arrangement = async (app: ElectronApplication): Promise<string[]> => (await editorState(app)).tabs.map((tab) => (tab.kind === 'terminal' ? 'terminal' : tab.title));

// A drop on the strip asks main the same way; main answers false for a tab already at that index.
async function moveTab(shell: Page, tabId: string, toIndex: number, moves = true): Promise<void> {
  expect(await shell.evaluate((request) => window.damoclesShell!.moveEditorTab(request), { tabId, toIndex })).toBe(moves);
}

/** Seeds an artifact of the chat, which then has a session, and opens it as the chat's page tab. */
async function openArtifactTab(app: ElectronApplication, home: HermeticHome, shell: Page): Promise<void> {
  const tab = await activeChat(app);
  // the composer attaches the active two.ts as context; leave it out, so the reply echoes the prompt alone
  const ideChip = tab.getByRole('button', { name: 'two.ts' });
  await expect(ideChip).toHaveAttribute('aria-pressed', 'true');
  await ideChip.click();
  await expect(ideChip).toHaveAttribute('aria-pressed', 'false');
  await sendAndAwaitEcho(tab, 'hello');
  const chatId = await chatIdOf(app, tab);
  const folder = path.join(home.damoclesDir, 'artifacts', chatId, ARTIFACT_NAME);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'index.html'), artifactPage(ARTIFACT_TITLE));
  fs.writeFileSync(path.join(folder, 'meta.json'), artifactMeta({ key: await selectedProjectKey(app), path: home.project, name: path.basename(home.project) }, chatId, ARTIFACT_TITLE, new Date()));
  await postFromWebview(tab, { type: 'openArtifactTab', artifactId: `${chatId}.${ARTIFACT_NAME}` });
  await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
}

async function moveTerminalToEditor(app: ElectronApplication): Promise<void> {
  const shell = await openTerminal(app);
  await terminalPane(shell).getByTestId('terminal-tab').click({ button: 'right' });
  const overlay = await readyOverlay(app);
  await expect(overlayMenu(overlay)).toBeVisible();
  await menuItem(overlay, 'moveToEditor').click();
  await expect.poll(async () => (await editorState(app)).tabs.some((tab) => tab.kind === 'terminal')).toBe(true);
}

test('Ctrl+Shift+PageUp and PageDown move a focused tab and, from the editor\'s text, the active tab; the tab menu moves it too; the order, an artifact tab\'s, a terminal\'s, a source control diff\'s and a timeline\'s place among the files included, survives a relaunch', async ({ foreground: _foreground, home, launch }) => {
  await initRepo(home, home.project, Object.fromEntries(REORDER_FILES.map((name) => [name, `export const n = '${name}';\n`])));
  // one.ts's working tree change, whose diff the relaunch reopens
  fs.writeFileSync(path.join(home.project, 'one.ts'), "export const n = 'one.ts, changed';\n");
  useTestProfile(home);
  const moved = ['two.ts', 'three.ts', 'one.ts'];
  const arranged = ['two.ts', ARTIFACT_TITLE, 'three.ts', 'terminal', 'one.ts'];
  await withStub(home, async () => {
    const { app, close } = await launch();
    const shell = await openReorderFiles(app, home);
    await editorTab(shell, 'two.ts').click();
    await editorTab(shell, 'two.ts').focus();
    await shell.keyboard.press('Control+Shift+PageUp');
    await expect.poll(() => tabTitles(app)).toEqual(['two.ts', 'one.ts', 'three.ts']);
    await expect(editorTab(shell, 'two.ts')).toBeFocused();
    await expect(shell.getByTestId('editor-tab-announcement')).toHaveText('two.ts moved to position 1 of 3');
    // the first tab takes the key and stays first; Right's focus move shows the key was handled
    await shell.keyboard.press('Control+Shift+PageUp');
    await shell.keyboard.press('ArrowRight');
    await expect(editorTab(shell, 'one.ts')).toBeFocused();
    expect(await tabTitles(app)).toEqual(['two.ts', 'one.ts', 'three.ts']);
    await shell.keyboard.press('Control+Shift+PageDown');
    await expect.poll(() => tabTitles(app)).toEqual(['two.ts', 'three.ts', 'one.ts']);
    await expect(editorTab(shell, 'one.ts')).toBeFocused();
    await expect(shell.getByTestId('editor-tab-announcement')).toHaveText('one.ts moved to position 3 of 3');
    await shell.keyboard.press('Control+Shift+PageUp');
    await expect.poll(() => tabTitles(app)).toEqual(['two.ts', 'one.ts', 'three.ts']);

    // In the text the key is the menu's Move Tab Right, on the active tab, an accelerator Playwright's key presses never reach.
    await codeEditor(shell).locator('.view-lines').click();
    await expect(codeEditor(shell).locator('.monaco-editor')).toHaveClass(/focused/);
    await pressKeys(app, '/shell/', 'PageDown', ['control', 'shift']);
    await expect.poll(() => tabTitles(app)).toEqual(REORDER_FILES);

    await editorTab(shell, 'one.ts').click({ button: 'right' });
    await chooseMenuItem(app, 'moveRight');
    await expect.poll(() => tabTitles(app)).toEqual(['two.ts', 'one.ts', 'three.ts']);
    await editorTab(shell, 'three.ts').click({ button: 'right' });
    const overlay = await readyOverlay(app);
    await expect(menuItem(overlay, 'moveRight')).toHaveAttribute('aria-disabled', 'true');
    await chooseMenuItem(app, 'moveLeft');
    await expect.poll(() => tabTitles(app)).toEqual(moved);

    // A page tab and a terminal come after the files until moved among them.
    await openArtifactTab(app, home, shell);
    await moveTerminalToEditor(app);
    await expect.poll(() => arrangement(app)).toEqual([...moved, ARTIFACT_TITLE, 'terminal']);
    const ids = (await editorState(app)).tabs.map((tab) => tab.id);
    // the page tab dragged along the strip onto three.ts's first half; the strip scrolls three.ts to its start, so both points are inside it
    await editorTab(shell, 'three.ts').evaluate((tab) => tab.scrollIntoView({ inline: 'start', block: 'nearest' }));
    await dragAndDrop(app, shell, { element: editorTab(shell, ARTIFACT_TITLE), x: 30 }, await tabPoint(editorTab(shell, 'three.ts'), 0.3));
    await expect.poll(() => arrangement(app)).toEqual(['two.ts', ARTIFACT_TITLE, 'three.ts', 'one.ts', 'terminal']);
    await moveTab(shell, ids[4]!, 3);
    await expect.poll(() => arrangement(app)).toEqual(arranged);

    // Source control's diff of one.ts and three.ts's timeline, each moved among the others.
    await openTool(shell, 'scm');
    const change = scmSection(shell).locator('[data-testid="scm-change"][data-group="workingTree"][data-path="one.ts"]');
    await expect(change).toBeVisible({ timeout: 30_000 });
    await change.click();
    await expect.poll(async () => (await editorState(app)).tabs.some((tab) => tab.kind === 'diff')).toBe(true);
    await editorTab(shell, 'three.ts').click();
    await clickMenu(app, 'damocles.git.openTimeline');
    await expect.poll(async () => (await editorState(app)).tabs.some((tab) => tab.kind === 'timeline')).toBe(true);
    const withScm = (await editorState(app)).tabs;
    await moveTab(shell, withScm.find((tab) => tab.kind === 'diff')!.id, 0);
    // the timeline opened right of three.ts, which the diff's move left at 4
    await moveTab(shell, withScm.find((tab) => tab.kind === 'timeline')!.id, 4, false);
    const arrangedWithScm = ['one.ts (Working Tree)', 'two.ts', ARTIFACT_TITLE, 'three.ts', 'Timeline: three.ts', 'terminal', 'one.ts'];
    await expect.poll(() => arrangement(app)).toEqual(arrangedWithScm);
    await close();

    // Each comes back under a new tab id, in its place as it arrives: the diff and the timeline once source control found
    // the repository again.
    const relaunched = await launch();
    const shellAgain = await shellPage(relaunched.app);
    await expect.poll(() => arrangement(relaunched.app), { timeout: 30_000 }).toEqual(arrangedWithScm);
    await expect(shellAgain.getByTestId('editor-tab')).toHaveText([/one\.ts \(Working Tree\)/, /two\.ts/, new RegExp(ARTIFACT_TITLE), /three\.ts/, /Timeline: three\.ts/, /.+/, /one\.ts/]);
    await expect(shellAgain.getByTestId('editor-tab').nth(5)).toHaveAttribute('data-kind', 'terminal');
    const kinds = (await editorState(relaunched.app)).tabs.map((tab) => tab.kind);
    expect([kinds[0], kinds[4]]).toEqual(['diff', 'timeline']);
  });
});
