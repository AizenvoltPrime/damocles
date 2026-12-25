import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test, type DesktopFixtures } from './support/fixtures';
import { writeAsar } from '../../scripts/asar-archive.ts';
import { ARCHIVE } from './support/asar';
import { onMainWindow, overlayPage, popupPage, popupToasts, pressKeys, PRIMARY, recordedToasts, recordToasts, selectedProjectKey, shellPage, shellState, typeAsUser, viewFocused } from './support/shell';
import { chooseMenuItem, focusedMenuItem, menuItem, overlayClosed, overlayMenu } from './support/overlay';
import { rootKey } from '../../src/desktop/preload/folder-root';
import { SHELL_CHANNELS, type ShellViewStateSave } from '../../src/desktop/preload/shell-channels';
import { holdInvoke } from './support/app';
import { filesChip, liveRecords, optIn, send, withStub } from './support/worktree-chat';
import { worktreeRepo } from './support/worktree-repo';
import { dismiss, openProjectChat } from './support/screenshots';
import { answerDialogs, answerOpenDialog, chatInput, TRUST_PROMPT } from './support/ui';
import { activeTab, bufferText, codeEditor, currentFilesRow, DOCUMENT_END, editorPane, editorShows, editorTab, filesRow, filesRowFocused, filesTree, focusFilesRow, openInEditor, quickOpen, quickPick, saveWithKeyboard } from './support/editor';
import { FILE_DRAG_MIME, FILES_ROW_DRAG_MIME } from '../../src/shared/file-drag';
import { clickSectionAction, projectRow, readyShell } from './support/shell-ui';
import { dockLayout, foldTools, openTool, toolPane, toolTab } from './support/dock';
import { writeUserSettings, type HermeticHome } from './support/hermetic';
import { colouredPixelsPerFrame } from './support/frames';
import { exists, writeTree } from './support/file-drops';
import { fixture } from './support/media';
import { PORTABLE_CONTENT_SIZE, setContentWidth } from './support/settings';

const clipboardKey = (letter: string): string => (process.platform === 'darwin' ? `⌘${letter}` : `Ctrl+${letter}`);
const DELETE_KEY = process.platform === 'darwin' ? '⌘⌫' : 'Del';

test('the Files tree lists the project lazily, hides files.exclude matches, and opens a file in the editor on click', async ({ foreground: _foreground, home, launch }) => {
  fs.mkdirSync(path.join(home.project, '.git'), { recursive: true });
  fs.writeFileSync(path.join(home.project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(home.project, 'src', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(home.project, 'src', 'deep', 'x.ts'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(home.project, 'README.md'), '# Readme\n');
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);

  await expect(filesRow(shell, 'src')).toBeVisible();
  await expect(filesRow(shell, 'README.md')).toBeVisible();
  // Material file icons load from the app protocol under the shell's CSP.
  for (const [row, icon] of [['src', 'folder-src'], ['README.md', 'readme']] as const) {
    const img = filesRow(shell, row).locator('img');
    await expect(img).toHaveAttribute('src', `app://damocles/desktop-shell/file-icons/${icon}.svg`);
    await expect.poll(() => img.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0)).toBe(true);
  }
  // Switching the file icon theme redraws the open tree without a reload.
  writeUserSettings(home, { 'damocles.desktop.fileIconTheme': 'minimal' });
  await expect(filesRow(shell, 'README.md').locator('img')).toHaveCount(0);
  await expect(filesRow(shell, 'README.md').locator('svg.lucide-book-open')).toBeVisible();
  writeUserSettings(home, { 'damocles.desktop.fileIconTheme': 'material' });
  await expect(filesRow(shell, 'README.md').locator('img')).toHaveCount(1);
  await expect(filesRow(shell, '.git')).toHaveCount(0);
  await expect(filesRow(shell, 'src/deep')).toHaveCount(0);
  await filesRow(shell, 'src').click();
  await expect(filesRow(shell, 'src')).toHaveAttribute('aria-expanded', 'true');
  await filesRow(shell, 'src/deep').click();
  await filesRow(shell, 'src/deep/x.ts').click();
  await expect(editorTab(shell, 'x.ts')).toHaveAttribute('aria-selected', 'true');
  await editorShows(shell, 'export const x = 1;');
  await expect(filesRow(shell, 'src/deep/x.ts')).toHaveAttribute('aria-selected', 'true');

  // Keyboard: the tree is one tab stop and holds focus, arrows walk its current row and Left closes a folder.
  await focusFilesRow(shell, 'src/deep/x.ts');
  await shell.keyboard.press('ArrowLeft');
  await filesRowFocused(shell, 'src/deep');
  await shell.keyboard.press('ArrowLeft');
  await expect(filesRow(shell, 'src/deep')).toHaveAttribute('aria-expanded', 'false');
  await filesRowFocused(shell, 'src/deep');
  await expect(filesTree(shell).locator('[tabindex]')).toHaveCount(0);

  await clickSectionAction(shell, 'files-collapse-all');
  await expect(filesRow(shell, 'src')).toHaveAttribute('aria-expanded', 'false');
});

test('expanding a folder swaps its Material icon without a frame that shows no icon', async ({ home, launch }) => {
  fs.mkdirSync(path.join(home.project, 'src'), { recursive: true });
  fs.writeFileSync(path.join(home.project, 'src', 'a.ts'), '\n');
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  // folder-src and folder-src-open are drawn in saturated colours, which colouredPixelsPerFrame counts.
  const icon = filesRow(shell, 'src').locator('img');
  await expect(icon).toHaveAttribute('src', /\/folder-src\.svg$/);
  await expect.poll(() => icon.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0)).toBe(true);
  const closed = await icon.elementHandle();
  const counts = await colouredPixelsPerFrame(app, shell, (await icon.boundingBox())!, () => filesRow(shell, 'src').click(), async () => {
    await expect(icon).toHaveAttribute('src', /\/folder-src-open\.svg$/);
    await expect.poll(() => icon.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0)).toBe(true);
  });
  // The same element changed its src: a replaced one would paint nothing until its image loaded.
  expect(await closed!.evaluate((element) => element.isConnected && element.getAttribute('src')?.endsWith('/folder-src-open.svg'))).toBe(true);
  // Screencast may drop a frame, so the element check above is the exact guard; the frames show what the user saw.
  expect(counts.length).toBeGreaterThan(1);
  expect(counts.filter((count) => count === 0)).toEqual([]);
});

test('New file, New folder and Rename use inline inputs, Delete moves to the trash after asking, and the copy actions write the clipboard', async ({ clipboard, home, launch }) => {
  fs.mkdirSync(path.join(home.project, 'src'), { recursive: true });
  fs.writeFileSync(path.join(home.project, 'src', 'old.ts'), 'export {};\n');
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);

  await filesRow(shell, 'src').click();
  await focusFilesRow(shell, 'src');
  await clickSectionAction(shell, 'files-new-file');
  const input = shell.getByTestId('files-edit-input');
  await expect(input).toBeFocused();
  await input.fill('fresh.ts');
  await input.press('Enter');
  await expect.poll(() => fs.existsSync(path.join(home.project, 'src', 'fresh.ts'))).toBe(true);
  await expect(filesRow(shell, 'src/fresh.ts')).toBeVisible();
  await expect(editorTab(shell, 'fresh.ts')).toHaveAttribute('aria-selected', 'true');
  // Creating a file opens it and focuses its editor (a user action); the next step starts once that has happened.
  await expect(shell.getByTestId('code-editor').locator('.monaco-editor')).toHaveClass(/focused/);

  await focusFilesRow(shell, 'src');
  await clickSectionAction(shell, 'files-new-folder');
  await shell.getByTestId('files-edit-input').fill('nested');
  await shell.getByTestId('files-edit-input').press('Enter');
  await expect.poll(() => fs.statSync(path.join(home.project, 'src', 'nested'), { throwIfNoEntry: false })?.isDirectory()).toBe(true);
  // Creating a folder focuses its row once its folder is listed again; the next step starts once that has happened.
  await filesRowFocused(shell, 'src/nested');

  // A name that exists is refused as it is typed: Enter does nothing, and leaving the box cancels it (VS Code's explorer).
  await focusFilesRow(shell, 'src/old.ts');
  await shell.keyboard.press('F2');
  await shell.getByTestId('files-edit-input').fill('fresh.ts');
  await expect(shell.getByTestId('files-edit-message')).toContainText('already exists');
  await expect(shell.getByTestId('files-edit-input')).toHaveAttribute('aria-invalid', 'true');
  await shell.getByTestId('files-edit-input').press('Enter');
  await expect(shell.getByTestId('files-edit-input')).toBeVisible();
  await filesRow(shell, 'src/nested').click();
  await expect(shell.getByTestId('files-edit-input')).toHaveCount(0);
  expect(fs.existsSync(path.join(home.project, 'src', 'old.ts'))).toBe(true);
  // The tree takes keys again, and leaving the box with a valid name renames.
  await focusFilesRow(shell, 'src/old.ts');
  await shell.keyboard.press('F2');
  await shell.getByTestId('files-edit-input').fill('renamed.ts');
  await expect(shell.getByTestId('files-edit-message')).toHaveCount(0);
  await filesRow(shell, 'src/nested').click();
  await expect.poll(() => fs.existsSync(path.join(home.project, 'src', 'renamed.ts'))).toBe(true);
  expect(fs.existsSync(path.join(home.project, 'src', 'old.ts'))).toBe(false);
  await expect(shell.getByTestId('files-edit-input')).toHaveCount(0);

  const overlay = await overlayPage(app);
  await filesRow(shell, 'src/renamed.ts').click({ button: 'right' });
  await expect(overlayMenu(overlay)).toBeVisible();
  await expect(overlay.getByTestId('overlay-menu-caption')).toHaveText('src/renamed.ts');
  expect(await overlayMenu(overlay).locator('[data-menu-item]').allTextContents()).toEqual([
    'OpenClick', 'Open in focus overlay', 'Mention in chatDrag',
    `Cut${clipboardKey('X')}`, `Copy${clipboardKey('C')}`, `Paste${clipboardKey('V')}`,
    'RenameF2', `Delete${DELETE_KEY}`, 'Copy path', 'Copy relative path', 'Reveal in File Explorer',
  ]);
  await menuItem(overlay, 'copyRelativePath').click();
  await expect.poll(() => clipboard.readText(app)).toBe(path.join('src', 'renamed.ts'));

  await focusFilesRow(shell, 'src/renamed.ts');
  await shell.keyboard.press('Delete');
  const dialog = overlay.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: /Move to Trash|Delete/ }).click();
  await expect.poll(() => fs.existsSync(path.join(home.project, 'src', 'renamed.ts'))).toBe(false);
  await expect(filesRow(shell, 'src/renamed.ts')).toHaveCount(0);
});

test('a markdown file offers Open preview and Open source; Mention in chat and a drag from Files both mention the file in the composer', async ({ home, launch }) => {
  fs.writeFileSync(path.join(home.project, 'NOTES.md'), '# Notes\n\nSome **bold** text.\n');
  const { app } = await launch();
  const chat = await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  const overlay = await overlayPage(app);

  await filesRow(shell, 'NOTES.md').click({ button: 'right' });
  expect(await overlayMenu(overlay).locator('[data-menu-item]').allTextContents()).toContain('Open previewClick');
  await menuItem(overlay, 'openSource').click();
  await expect.poll(async () => (await activeTab(app))?.kind).toBe('code');
  await filesRow(shell, 'NOTES.md').click();
  await expect.poll(async () => (await activeTab(app))?.kind).toBe('markdownPreview');
  await expect(shell.getByTestId('markdown-preview').locator('h1')).toHaveText('Notes');
  await expect(shell.getByTestId('markdown-preview').locator('strong')).toHaveText('bold');

  await filesRow(shell, 'NOTES.md').click({ button: 'right' });
  await menuItem(overlay, 'mention').click();
  await expect(chatInput(chat)).toHaveValue('@NOTES.md ');
  await chatInput(chat).fill('');

  // A drag carries the project and relative path; the composer turns the drop into the same mention core resolves.
  const payload = await filesRow(shell, 'NOTES.md').evaluate((row, mime) => {
    const data = new DataTransfer();
    row.dispatchEvent(new DragEvent('dragstart', { dataTransfer: data, bubbles: true, cancelable: true }));
    return data.getData(mime);
  }, FILE_DRAG_MIME);
  expect(JSON.parse(payload)).toEqual({ projectKey: await selectedProjectKey(app), relativePaths: ['NOTES.md'] });
  const composer = chat.getByTestId('composer');
  await composer.evaluate((card, [mime, value]) => {
    const data = new DataTransfer();
    data.setData(mime, value);
    card.dispatchEvent(new DragEvent('dragenter', { dataTransfer: data, bubbles: true, cancelable: true }));
    card.dispatchEvent(new DragEvent('dragover', { dataTransfer: data, bubbles: true, cancelable: true }));
  }, [FILE_DRAG_MIME, payload] as const);
  await expect(chat.getByTestId('composer-drop-target')).toHaveText('Drop to mention in chat');
  await composer.evaluate((card, [mime, value]) => {
    const data = new DataTransfer();
    data.setData(mime, value);
    card.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
  }, [FILE_DRAG_MIME, payload] as const);
  await expect(chat.getByTestId('composer-drop-target')).toBeHidden();
  await expect(chatInput(chat)).toHaveValue('@NOTES.md ');
});

test('the active editor file is revealed in Files: its folders expand, its row is selected and scrolled into view, and focus stays in the editor', async ({ foreground: _foreground, home, launch }) => {
  // Sixty folders above src push its rows below the fold.
  for (let i = 0; i < 60; i++) fs.mkdirSync(path.join(home.project, `dir${String(i).padStart(2, '0')}`));
  fs.writeFileSync(path.join(home.project, 'dir00', 'a.ts'), 'export const a = 1;\n');
  fs.mkdirSync(path.join(home.project, 'src', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(home.project, 'src', 'deep', 'x.ts'), 'export const x = 1;\n');
  fs.mkdirSync(path.join(home.project, 'node_modules', 'pkg'), { recursive: true });
  fs.writeFileSync(path.join(home.project, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await expect(filesRow(shell, 'dir00')).toBeVisible();

  const overlay = await quickOpen(app, 'deep/x.ts');
  await expect(quickPick(overlay).getByTestId('quick-pick-item').first()).toContainText('x.ts');
  await overlay.getByTestId('quick-pick-input').press('Enter');
  await editorShows(shell, 'export const x = 1;');
  const row = filesRow(shell, 'src/deep/x.ts');
  await expect(filesRow(shell, 'src/deep')).toHaveAttribute('aria-expanded', 'true');
  await expect(row).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => currentFilesRow(shell)).toBe('src/deep/x.ts');
  await expect(row).toBeInViewport();
  await expect(filesTree(shell)).not.toBeFocused();

  await filesTree(shell).evaluate((tree) => { tree.scrollTop = 0; });
  await openInEditor(app, { projectKey: await selectedProjectKey(app), relativePath: 'dir00/a.ts' });
  await expect(filesRow(shell, 'dir00/a.ts')).toHaveAttribute('aria-selected', 'true');
  // Switching back to the tab reveals its file again.
  await editorTab(shell, 'x.ts').click();
  await expect(row).toBeInViewport();
  await expect(row).toHaveAttribute('aria-selected', 'true');

  // node_modules is VS Code's autoRevealExclude default: the tree stays as it is.
  await openInEditor(app, { projectKey: await selectedProjectKey(app), relativePath: 'node_modules/pkg/index.js' });
  await expect(editorTab(shell, 'index.js')).toHaveAttribute('aria-selected', 'true');
  await expect(filesRow(shell, 'node_modules')).toHaveAttribute('aria-expanded', 'false');
});

test('a Quick Open from a focused Files row moves keyboard focus to a viewer\'s tab in the strip or a file\'s editor, also when it shows a hidden editor pane', async ({ foreground: _foreground, home, launch }) => {
  fs.mkdirSync(path.join(home.project, 'src', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(home.project, 'src', 'deep', 'x.ts'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(home.project, 'src', 'deep', 'clip.mp4'), fixture('landscape.mp4'));
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openInEditor(app, { projectKey: await selectedProjectKey(app), relativePath: 'src/deep/x.ts' });
  await editorShows(shell, 'export const x = 1;');
  await expect(filesRow(shell, 'src/deep/x.ts')).toBeVisible();

  await focusFilesRow(shell, 'src/deep/x.ts');
  const mediaPick = await quickOpen(app, 'deep/clip.mp4');
  await expect(quickPick(mediaPick).getByTestId('quick-pick-item').first()).toContainText('clip.mp4');
  await mediaPick.getByTestId('quick-pick-input').press('Enter');
  await expect.poll(async () => (await activeTab(app))?.kind).toBe('media');
  await expect(editorTab(shell, 'clip.mp4')).toBeFocused();
  await expect.poll(() => currentFilesRow(shell)).toBe('src/deep/clip.mp4');
  await expect(filesTree(shell)).not.toBeFocused();

  // An open that also shows the pane, hidden since its last tab closed, moves focus as well: to a viewer's tab and to a file's editor.
  const quickOpenIntoHiddenPane = async (openTabs: readonly string[], query: string) => {
    for (const title of openTabs) {
      await editorTab(shell, title).click();
      await editorTab(shell, title).getByTestId('editor-tab-close').click();
    }
    await expect(editorPane(shell)).toBeHidden();
    await focusFilesRow(shell, 'src/deep/x.ts');
    const pick = await quickOpen(app, query);
    await expect(quickPick(pick).getByTestId('quick-pick-item').first()).toContainText(path.posix.basename(query));
    await pick.getByTestId('quick-pick-input').press('Enter');
  };
  await quickOpenIntoHiddenPane(['x.ts', 'clip.mp4'], 'deep/clip.mp4');
  await expect(editorTab(shell, 'clip.mp4')).toBeFocused();
  await expect(editorTab(shell, 'clip.mp4')).toBeInViewport({ ratio: 1 });
  await expect(filesTree(shell)).not.toBeFocused();
  await quickOpenIntoHiddenPane(['clip.mp4'], 'deep/x.ts');
  await editorShows(shell, 'export const x = 1;');
  await expect(codeEditor(shell).locator(':focus')).toHaveCount(1);
  await expect(filesTree(shell)).not.toBeFocused();
});

test('a slow Quick Open from a focused Files row still focuses its editor after a key that moves nothing, and not once an arrow key moved to another row', async ({ foreground: _foreground, home, launch }) => {
  // Sixty folders above src push its rows below the fold, so the reveal scrolls the row the key came on away.
  for (let i = 0; i < 60; i++) fs.mkdirSync(path.join(home.project, `dir${String(i).padStart(2, '0')}`));
  fs.mkdirSync(path.join(home.project, 'src'));
  for (const name of ['one.ts', 'two.ts']) fs.writeFileSync(path.join(home.project, 'src', name), `export const at = '${name}';\n`);
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  const slowOpen = async (name: string): Promise<() => Promise<void>> => {
    await focusFilesRow(shell, 'dir00');
    const release = await holdInvoke(app, SHELL_CHANNELS.editorGetDocument);
    const pick = await quickOpen(app, `src/${name}`);
    await expect(quickPick(pick).getByTestId('quick-pick-item').first()).toContainText(name);
    await pick.getByTestId('quick-pick-input').press('Enter');
    await expect(editorTab(shell, name)).toHaveAttribute('aria-selected', 'true');
    await expect(quickPick(pick)).toHaveCount(0);
    return release;
  };

  const releaseOne = await slowOpen('one.ts');
  await shell.keyboard.press('q');
  await filesRowFocused(shell, 'src/one.ts');
  await expect(filesRow(shell, 'dir00')).toHaveCount(0);
  await releaseOne();
  await editorShows(shell, "export const at = 'one.ts';");
  await expect(codeEditor(shell).locator(':focus')).toHaveCount(1);

  const releaseTwo = await slowOpen('two.ts');
  await filesRowFocused(shell, 'src/two.ts');
  await shell.keyboard.press('ArrowUp');
  await releaseTwo();
  await editorShows(shell, "export const at = 'two.ts';");
  await filesRowFocused(shell, 'src/one.ts');
});

// Main's next read of a file named `name` waits before it opens it, as on a slow disk, until released.
async function holdRead(app: ElectronApplication, name: string): Promise<{ readonly reached: () => Promise<boolean>; readonly release: () => Promise<void> }> {
  await app.evaluate((_electron, target) => {
    // Main's bundled code reads through original-fs (scripts/esbuild-original-fs.ts).
    const reads = (process.getBuiltinModule('original-fs') as typeof import('node:fs')).promises;
    const { basename } = process.getBuiltinModule('node:path');
    const open = reads.open;
    const hold = globalThis as { __e2eReleaseRead?: (() => void) | undefined };
    reads.open = async (opened, flags, mode) => {
      if (basename(String(opened)) === target) {
        reads.open = open;
        await new Promise<void>((resolve) => { hold.__e2eReleaseRead = resolve; });
        hold.__e2eReleaseRead = undefined;
      }
      return open.call(reads, opened, flags, mode);
    };
  }, name);
  return {
    reached: () => app.evaluate(() => (globalThis as { __e2eReleaseRead?: () => void }).__e2eReleaseRead !== undefined),
    release: () => app.evaluate(() => (globalThis as { __e2eReleaseRead?: () => void }).__e2eReleaseRead!()),
  };
}

test('a Quick Open of a file main is slow to read shows its tab and leaves keyboard focus in the composer the user types in meanwhile, and takes focus when nothing was typed', async ({ foreground: _foreground, home, launch }) => {
  const contentOf = (name: string): string => `export const at = '${name}';`;
  for (const name of ['typed.ts', 'idle.ts']) fs.writeFileSync(path.join(home.project, name), contentOf(name));
  const { app } = await launch();
  const chat = await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  const composer = chatInput(chat);
  const slowOpen = async (name: string): Promise<() => Promise<void>> => {
    await composer.click();
    // Quick Open returns focus to the view that held it when it opened.
    await expect.poll(() => viewFocused(app, chat)).toBe(true);
    const read = await holdRead(app, name);
    const pick = await quickOpen(app, name, chat.url());
    await expect(quickPick(pick).getByTestId('quick-pick-item').first()).toContainText(name);
    await pick.getByTestId('quick-pick-input').press('Enter');
    await expect.poll(read.reached).toBe(true);
    await expect(quickPick(pick)).toHaveCount(0);
    await expect.poll(() => viewFocused(app, chat)).toBe(true);
    await expect(composer).toBeFocused();
    await expect(editorTab(shell, name)).toHaveCount(0);
    return read.release;
  };

  const releaseTyped = await slowOpen('typed.ts');
  await typeAsUser(app, 'still');
  await expect(composer).toHaveValue('still');
  await releaseTyped();
  await expect(editorTab(shell, 'typed.ts')).toHaveAttribute('aria-selected', 'true');
  await editorShows(shell, contentOf('typed.ts'));
  await expect(codeEditor(shell).locator(':focus')).toHaveCount(0);
  await typeAsUser(app, 'here');
  await expect(composer).toHaveValue('stillhere');
  expect(await viewFocused(app, chat)).toBe(true);
  expect(await bufferText(shell)).toBe(contentOf('typed.ts'));
  await expect(editorTab(shell, 'typed.ts')).not.toHaveAttribute('data-dirty', 'true');
  expect(fs.readFileSync(path.join(home.project, 'typed.ts'), 'utf8')).toBe(contentOf('typed.ts'));

  const releaseIdle = await slowOpen('idle.ts');
  await releaseIdle();
  await editorShows(shell, contentOf('idle.ts'));
  await expect.poll(() => viewFocused(app, shell)).toBe(true);
  await expect(codeEditor(shell).locator(':focus')).toHaveCount(1);
  await expect(composer).toHaveValue('stillhere');
});

test('Files holds keyboard focus on the tree: a ring marks the current row, one scrolled away comes back with the next key, its menu and a delete act on it, and the row after a deleted one takes its place', async ({ foreground: _foreground, home, launch }) => {
  for (let i = 0; i < 60; i++) fs.mkdirSync(path.join(home.project, `dir${String(i).padStart(2, '0')}`));
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  const overlay = await overlayPage(app);
  const outline = (treePath: string): Promise<string> => filesRow(shell, treePath).evaluate((row) => getComputedStyle(row).outlineStyle);

  // a click shows no ring, the first key after it does
  await filesRow(shell, 'dir00').click();
  await expect(filesTree(shell)).toBeFocused();
  expect(await outline('dir00')).toBe('none');
  await shell.keyboard.press('ArrowDown');
  await filesRowFocused(shell, 'dir01');
  // forced colors outline the selected row too, in the text color, and the current row's ring in the focus color
  expect(await selectedRows(shell)).toEqual(['dir00']);
  const drawn = (treePath: string): Promise<{ style: string; width: string; color: string }> => filesRow(shell, treePath).evaluate((row) => {
    const { outlineStyle, outlineWidth, outlineColor } = getComputedStyle(row);
    return { style: outlineStyle, width: outlineWidth, color: outlineColor };
  });
  const systemColor = (name: string): Promise<string> => shell.evaluate((color) => {
    const probe = document.createElement('span');
    probe.style.color = color;
    document.body.append(probe);
    const { color: resolved } = getComputedStyle(probe);
    probe.remove();
    return resolved;
  }, name);
  await shell.emulateMedia({ forcedColors: 'active' });
  await expect.poll(() => drawn('dir01')).toEqual({ style: 'solid', width: '2px', color: await systemColor('Highlight') });
  expect(await drawn('dir00')).toEqual({ style: 'solid', width: '2px', color: await systemColor('CanvasText') });
  expect(await systemColor('Highlight')).not.toBe(await systemColor('CanvasText'));

  await shell.keyboard.press('Escape');
  expect(await selectedRows(shell)).toEqual([]);
  for (const forcedColors of ['none', 'active'] as const) {
    await shell.emulateMedia({ forcedColors });
    await expect.poll(() => outline('dir01'), forcedColors).toBe('solid');
    expect(await outline('dir00'), forcedColors).toBe('none');
  }
  await shell.emulateMedia({ forcedColors: null });

  // the wheel scrolls the current row out of the rows the list renders
  await filesTree(shell).hover();
  await shell.mouse.wheel(0, 2000);
  await expect(filesRow(shell, 'dir01')).toHaveCount(0);
  await expect(filesTree(shell)).not.toHaveAttribute('aria-activedescendant');
  await expect(filesTree(shell)).toBeFocused();
  await shell.keyboard.press('ArrowDown');
  await filesRowFocused(shell, 'dir02');
  await expect(filesRow(shell, 'dir02')).toBeInViewport({ ratio: 1 });

  // Playwright's key release reaches the shell too, which Chromium on Windows turns into a contextmenu event of the tree
  await shell.keyboard.press('Shift+F10');
  await expect(overlay.getByTestId('overlay-menu-caption')).toHaveText('dir02');
  await expect(menuItem(overlay, 'rename')).toBeVisible();
  await overlay.keyboard.press('Escape');
  await expect(overlayMenu(overlay)).toHaveCount(0);
  await filesRowFocused(shell, 'dir02');

  await shell.keyboard.press('Delete');
  const dialog = overlay.getByRole('alertdialog');
  await dialog.getByRole('button', { name: /Move to Trash|Delete/ }).click();
  await expect(filesRow(shell, 'dir02')).toHaveCount(0);
  await filesRowFocused(shell, 'dir03');
  await shell.keyboard.press('Delete');
  await expect(dialog).toContainText('dir03');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await filesRowFocused(shell, 'dir03');
});

test('a row drag held at the bottom edge of Files scrolls the tree at its own pace, not one held mid-tree, and ends with the drag after its row scrolled away', async ({ foreground: _foreground, home, launch }) => {
  // Eighty folders push the tree past its height.
  for (let i = 0; i < 80; i++) fs.mkdirSync(path.join(home.project, `dir${String(i).padStart(2, '0')}`));
  writeUserSettings(home, { 'damocles.desktop.files.confirmDragAndDrop': false });
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await expect(filesRow(shell, 'dir00')).toBeVisible();
  const tree = filesTree(shell);
  const box = (await tree.boundingBox())!;
  const x = box.x + 40;
  const middle = box.y + box.height / 2;
  const nearEdge = box.y + box.height - 5;

  // A mouse drag, not dispatched DragEvents: only a drag through Chromium's pipeline starts its own edge scroll.
  const startDrag = async (row: string) => {
    const at = (await filesRow(shell, row).boundingBox())!;
    await shell.mouse.move(at.x + 20, at.y + at.height / 2);
    await shell.mouse.down();
    await shell.mouse.move(at.x + 30, at.y + at.height / 2 + 10, { steps: 3 });
  };
  // Playwright sends no dragover while the pointer rests, so a 1px move every 50 ms stands in for Chromium's repeats.
  const hold = async (y: number, ms: number) => {
    for (let i = 0, end = Date.now() + ms; Date.now() < end; i++) {
      await shell.mouse.move(x + (i % 2), y);
      await shell.waitForTimeout(50);
    }
  };
  // The tree each frame from here until `frames.stop`: how far it scrolled since the last frame, its width and overflow.
  const frames = {
    start: () => tree.evaluate((element) => {
      const seen: Array<{ step: number; width: number; overflow: string }> = [];
      let last = element.scrollTop;
      let on = true;
      const tick = () => {
        seen.push({ step: element.scrollTop - last, width: element.clientWidth, overflow: getComputedStyle(element).overflowY });
        last = element.scrollTop;
        if (on) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      (window as unknown as { stopFrames: () => typeof seen }).stopFrames = () => { on = false; return seen; };
    }),
    stop: () => tree.evaluate(() => (window as unknown as { stopFrames: () => Array<{ step: number; width: number; overflow: string }> }).stopFrames()),
  };
  const maxStep = await shell.evaluate(() => Math.ceil(Number.parseFloat(getComputedStyle(document.documentElement).fontSize) * 0.875));
  const source = await filesRow(shell, 'dir00').elementHandle();

  await startDrag('dir00');
  await shell.mouse.move(x, middle, { steps: 5 });
  await frames.start();
  await hold(middle, 500);
  const held = await frames.stop();
  // Mid-tree the overflow stays auto, so the wheel and the scrollbar still work during the drag.
  expect(held.map((frame) => frame.step).filter((step) => step !== 0)).toEqual([]);
  expect(new Set(held.map((frame) => frame.overflow))).toEqual(new Set(['auto']));

  await frames.start();
  await shell.mouse.move(x, nearEdge, { steps: 4 });
  // The tree scrolls a step a frame, so how long dir00 takes to scroll away follows the frame rate (software GL on linux-x64).
  await expect.poll(async () => {
    await hold(nearEdge, 100);
    return source!.evaluate((row) => row.isConnected);
  }, { intervals: [0] }).toBe(false);
  await shell.mouse.move(x, middle, { steps: 4 });
  await hold(middle, 200);
  const edge = await frames.stop();
  expect(edge.reduce((sum, frame) => sum + frame.step, 0)).toBeGreaterThan(0);
  // Chromium's own edge scroll, held off by the hidden overflow, would add its steps to ours.
  expect(Math.max(...edge.map((frame) => frame.step))).toBeLessThanOrEqual(maxStep);
  expect(new Set(edge.map((frame) => frame.overflow))).toEqual(new Set(['auto', 'hidden']));
  expect(edge.at(-1)!.overflow).toBe('auto');
  // scrollbar-gutter keeps the scrollbar's room while the overflow is hidden.
  expect(new Set(edge.map((frame) => frame.width)).size).toBe(1);

  // Released where nothing takes it, the drag's dragend still reaches the unmounted source row, and the tree lets it go.
  expect(await source!.evaluate((row) => row.isConnected)).toBe(false);
  await shell.mouse.move(x, box.y - 10, { steps: 4 });
  await shell.mouse.up();
  const stopped = await tree.evaluate((element) => element.scrollTop);
  await shell.waitForTimeout(300);
  expect(await tree.evaluate((element) => element.scrollTop)).toBe(stopped);
  // A row drag is taken only while this tree's own drag is live: over a folder that would take dir00, this one is refused.
  const forgedTaken = await shell.evaluate(([px, py, mime]) => {
    const folder = document.elementFromPoint(px as number, py as number)!.closest('[data-tree-path]')!;
    const data = new DataTransfer();
    data.setData(mime as string, '');
    const event = new DragEvent('dragover', { dataTransfer: data, bubbles: true, cancelable: true });
    folder.dispatchEvent(event);
    return event.defaultPrevented;
  }, [x, middle, FILES_ROW_DRAG_MIME] as const);
  expect(forgedTaken).toBe(false);

  // Dropped on a folder after its row scrolled away, the row moves there.
  await tree.evaluate((element) => { element.scrollTop = 0; });
  const dropped = await filesRow(shell, 'dir00').elementHandle();
  await startDrag('dir00');
  await shell.mouse.move(x, nearEdge, { steps: 5 });
  await expect.poll(async () => {
    await hold(nearEdge, 100);
    return dropped!.evaluate((row) => row.isConnected);
  }, { intervals: [0] }).toBe(false);
  await shell.mouse.move(x, middle, { steps: 4 });
  const target = await shell.evaluate(([px, py]) => document.elementFromPoint(px!, py!)?.closest<HTMLElement>('[data-tree-path]')?.dataset.treePath, [x, middle]);
  expect(target).toMatch(/^dir(?!00)\d\d$/);
  await hold(middle, 200);
  await shell.mouse.up();
  await expect.poll(() => fs.existsSync(path.join(home.project, target!, 'dir00'))).toBe(true);
});

test('the markdown preview fills the pane, and a table keeps its short columns whole beside a long cell', async ({ home, launch }) => {
  const goal = 'Send any health-check photo that is not a hardcoded sample to the real detector over the speech service tailnet. '.repeat(4);
  fs.writeFileSync(path.join(home.project, 'PLAN.md'), `# Plan\n\n| Stream | Status | Goal |\n| --- | --- | --- |\n| green-ai | active | ${goal} |\n`);
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await filesRow(shell, 'PLAN.md').click();
  const preview = shell.getByTestId('markdown-preview');
  await expect(preview.locator('th', { hasText: 'Status' })).toBeVisible();

  // A cell's word on one line: the anywhere wrap shrank these columns to one character, one letter per line.
  const lines = (cell: string): Promise<number> => preview.locator('th, td').filter({ hasText: new RegExp(`^${cell}$`) }).evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
  });
  // green-ai may still wrap at its hyphen, as in VS Code's preview.
  const cells = ['Stream', 'Status', 'active'];
  expect(Object.fromEntries(await Promise.all(cells.map(async (cell) => [cell, await lines(cell)] as const)))).toEqual(Object.fromEntries(cells.map((cell) => [cell, 1])));
  const widths = await preview.evaluate((container) => ({ pane: container.clientWidth, article: container.querySelector('article')!.getBoundingClientRect().width }));
  expect(widths.article).toBe(widths.pane);
});

test('a Files rename moves the open tab, its unsaved text and caret to a model at the new path, and a deleted file\'s tab is marked Deleted, clean, until a save recreates it', async ({ foreground: _foreground, home, launch }) => {
  fs.mkdirSync(path.join(home.project, 'src'), { recursive: true });
  const notes = path.join(home.project, 'src', 'notes.js');
  const renamed = path.join(home.project, 'src', 'renamed.ts');
  fs.writeFileSync(notes, 'const typed: number = 1;\n');
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  const errors = codeEditor(shell).locator('.squiggly-error');
  await filesRow(shell, 'src').click();
  await filesRow(shell, 'src/notes.js').click();
  await expect(editorTab(shell, 'notes.js')).toHaveAttribute('aria-selected', 'true');
  await editorShows(shell, 'const typed');
  // A type annotation is a syntax error in a .js file.
  await expect(errors.first()).toBeVisible();
  await codeEditor(shell).locator('.view-lines').click();
  await shell.keyboard.press(DOCUMENT_END);
  await shell.keyboard.type('// unsaved');
  await expect(editorTab(shell, 'notes.js')).toHaveAttribute('data-dirty', 'true');
  const tabId = (await activeTab(app))!.id;

  await focusFilesRow(shell, 'src/notes.js');
  await shell.keyboard.press('F2');
  await shell.getByTestId('files-edit-input').fill('renamed.ts');
  await shell.getByTestId('files-edit-input').press('Enter');
  await expect.poll(() => fs.existsSync(renamed)).toBe(true);
  await expect.poll(() => activeTab(app)).toMatchObject({ id: tabId, title: 'renamed.ts', relativePath: 'src/renamed.ts', dirty: true });
  await expect(shell.getByTestId('editor-tab')).toHaveCount(1);
  await filesRowFocused(shell, 'src/renamed.ts');
  await editorShows(shell, '// unsaved');
  // The model now lives at renamed.ts, so the TypeScript service reads the annotation as TypeScript.
  await expect(errors).toHaveCount(0);
  // As in VS Code, undo starts afresh on the moved model, and the caret stays where it was.
  await editorTab(shell, 'renamed.ts').click();
  await expect(codeEditor(shell).locator('.monaco-editor')).toHaveClass(/focused/);
  await shell.keyboard.press('ControlOrMeta+Z');
  await shell.keyboard.type('!');
  await expect.poll(() => bufferText(shell)).toContain('// unsaved!');
  await saveWithKeyboard(app);
  await expect.poll(() => fs.readFileSync(renamed, 'utf8')).toContain('// unsaved!');
  expect(fs.existsSync(notes)).toBe(false);
  await expect(editorTab(shell, 'renamed.ts')).not.toHaveAttribute('data-dirty', 'true');

  // Deleted on disk: the tab stays, struck through and clean, and Ctrl+S writes the file back (VS Code's orphaned editor).
  fs.rmSync(renamed);
  await expect(editorTab(shell, 'renamed.ts')).toHaveAttribute('data-deleted', 'true');
  await expect(editorTab(shell, 'renamed.ts').getByTestId('editor-tab-title')).toHaveCSS('text-decoration-line', 'line-through');
  await expect(editorTab(shell, 'renamed.ts')).toHaveAttribute('title', /renamed\.ts\nDeleted$/);
  expect((await activeTab(app))?.dirty).toBe(false);
  await codeEditor(shell).locator('.view-lines').click();
  await saveWithKeyboard(app);
  await expect.poll(() => fs.existsSync(renamed)).toBe(true);
  expect(fs.readFileSync(renamed, 'utf8')).toContain('// unsaved!');
  await expect(editorTab(shell, 'renamed.ts')).not.toHaveAttribute('data-deleted');
});

const HOOKS = { env: { DAMOCLES_E2E_HOOKS: '1' } };

// names: only entries with these base names fail; once per app, since each call wraps the hook before it.
async function failFiles(app: ElectronApplication, failure: { trash?: string; remove?: string; names?: readonly string[] }): Promise<void> {
  await app.evaluate((_electron, arg) => {
    (globalThis as unknown as { __damoclesE2e: { failFiles(failure: object): void } }).__damoclesE2e.failFiles(arg);
  }, failure);
}

test('a failed move to the trash offers Delete Permanently after a confirmation, and a failed delete is one toast naming the file and the reason', async ({ home, launch }) => {
  fs.mkdirSync(path.join(home.project, 'src'), { recursive: true });
  const locked = path.join(home.project, 'src', 'locked.ts');
  const kept = path.join(home.project, 'src', 'kept.ts');
  fs.writeFileSync(locked, 'export {};\n');
  fs.writeFileSync(kept, 'export {};\n');
  const { app } = await launch(HOOKS);
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  const overlay = await overlayPage(app);
  const dialog = overlay.getByRole('alertdialog');
  await failFiles(app, { trash: 'The Recycle Bin is not available' });

  await filesRow(shell, 'src').click();
  await focusFilesRow(shell, 'src/locked.ts');
  await shell.keyboard.press('Delete');
  await dialog.getByRole('button', { name: 'Move to Trash' }).click();
  await expect(dialog).toContainText("'locked.ts' could not be moved to the trash. Do you want to delete it permanently instead?");
  await expect(dialog).toContainText('The Recycle Bin is not available');
  await expect(dialog).toContainText('This action is irreversible.');
  await dialog.getByRole('button', { name: 'Delete Permanently' }).click();
  await expect.poll(() => fs.existsSync(locked)).toBe(false);
  await expect(filesRow(shell, 'src/locked.ts')).toHaveCount(0);

  await failFiles(app, { remove: 'EBUSY: resource busy or locked' });
  await focusFilesRow(shell, 'src/kept.ts');
  await shell.keyboard.press('Delete');
  await dialog.getByRole('button', { name: 'Move to Trash' }).click();
  await dialog.getByRole('button', { name: 'Delete Permanently' }).click();
  const toast = popupToasts(await popupPage(app)).filter({ hasText: 'Damocles could not delete' });
  await expect(toast).toHaveCount(1);
  await expect(toast).toContainText('Damocles could not delete kept.ts: EBUSY: resource busy or locked');
  expect(fs.existsSync(kept)).toBe(true);
  // The tree stays as the disk is and takes keys again.
  await expect(filesRow(shell, 'src/kept.ts')).toBeVisible();
  await focusFilesRow(shell, 'src/kept.ts');
  await shell.keyboard.press('Delete');
  await expect(dialog).toContainText("Are you sure you want to delete 'kept.ts'?");
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(toast).toHaveCount(1);
});

test('Delete Permanently removes a folder holding an .asar archive, and a lone archive', async ({ home, launch }) => {
  const bundle = path.join(home.project, 'bundle');
  fs.mkdirSync(path.join(bundle, 'resources'), { recursive: true });
  writeAsar(path.join(bundle, 'app.asar'), ARCHIVE);
  writeAsar(path.join(bundle, 'resources', 'default_app.asar'), ARCHIVE);
  const lone = path.join(home.project, 'x.asar');
  writeAsar(lone, ARCHIVE);
  const { app } = await launch(HOOKS);
  await recordToasts(app);
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  const dialog = (await overlayPage(app)).getByRole('alertdialog');
  await failFiles(app, { trash: 'The Recycle Bin is not available' });

  for (const [row, target] of [['bundle', bundle], ['x.asar', lone]] as const) {
    await focusFilesRow(shell, row);
    await shell.keyboard.press('Delete');
    await dialog.getByRole('button', { name: 'Move to Trash' }).click();
    await dialog.getByRole('button', { name: 'Delete Permanently' }).click();
    // The failure toast, when there is one, names why the entry is still there.
    await expect.poll(async () => {
      if (!fs.existsSync(target)) return 'gone';
      return (await recordedToasts(app)).find((toast) => toast.message.includes('could not delete'))?.message ?? 'present';
    }, { timeout: 15_000 }).toBe('gone');
    await expect(filesRow(shell, row)).toHaveCount(0);
  }
  expect((await recordedToasts(app)).find((toast) => toast.message.includes('could not delete'))).toBeUndefined();
});

test('New file in a folder that cannot be listed opens no name box, is one toast naming the folder, and the tree takes keys again', async ({ foreground: _foreground, home, launch }) => {
  // A folder link lists as a folder; its target removed after that, the folder cannot be listed.
  const outside = path.join(path.dirname(home.project), 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(outside, path.join(home.project, 'linked'), 'junction');
  fs.writeFileSync(path.join(home.project, 'notes.txt'), 'notes\n');
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);

  await expect(filesRow(shell, 'linked')).toBeVisible();
  fs.rmSync(outside, { recursive: true, force: true });
  await focusFilesRow(shell, 'linked');
  await clickSectionAction(shell, 'files-new-file');
  const toast = popupToasts(await popupPage(app)).filter({ hasText: 'Damocles could not open the folder' });
  await expect(toast).toHaveCount(1);
  await expect(toast).toContainText('Damocles could not open the folder linked: It is no longer there.');
  await expect(shell.getByTestId('files-edit-input')).toHaveCount(0);
  await focusFilesRow(shell, 'notes.txt');
  await shell.keyboard.press('F2');
  await expect(shell.getByTestId('files-edit-input')).toBeFocused();
  await shell.keyboard.press('Escape');
});

test('expanding a folder that cannot be listed, by click or by key, collapses it and is one toast per expand', async ({ home, launch }) => {
  const outside = path.join(path.dirname(home.project), 'outside');
  fs.mkdirSync(outside, { recursive: true });
  fs.symlinkSync(outside, path.join(home.project, 'linked'), 'junction');
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);

  await expect(filesRow(shell, 'linked')).toBeVisible();
  fs.rmSync(outside, { recursive: true, force: true });
  await filesRow(shell, 'linked').click();
  const toast = popupToasts(await popupPage(app)).filter({ hasText: 'Damocles could not open the folder linked: It is no longer there.' });
  await expect(toast).toHaveCount(1);
  await expect(filesRow(shell, 'linked')).toHaveAttribute('aria-expanded', 'false');
  await focusFilesRow(shell, 'linked');
  await shell.keyboard.press('ArrowRight');
  await expect(toast).toHaveCount(2);
  await expect(filesRow(shell, 'linked')).toHaveAttribute('aria-expanded', 'false');
});

test('a linked folder outside the project shows its link badge, expands, stays live, and a file opened through it is revealed and its path copied through the link', async ({ clipboard, home, launch }) => {
  const outside = path.join(path.dirname(home.project), 'shared');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'first.ts'), 'export const first = 1;\n');
  fs.symlinkSync(outside, path.join(home.project, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.writeFileSync(path.join(home.project, 'notes.txt'), 'notes\n');
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);

  const linked = filesRow(shell, 'linked');
  await expect(linked.getByTestId('file-icon-link')).toBeVisible();
  await expect(linked).toHaveAttribute('title', /^linked\nLink to .*shared/);
  await expect(linked.getByTestId('files-link')).toHaveText(/^Link to .*shared/);
  await expect(filesRow(shell, 'notes.txt').getByTestId('file-icon-link')).toHaveCount(0);

  await linked.click();
  await expect(linked).toHaveAttribute('aria-expanded', 'true');
  await expect(filesRow(shell, 'linked/first.ts')).toBeVisible();
  // another process writes into the target: the expanded linked folder shows it
  fs.writeFileSync(path.join(outside, 'second.ts'), 'export const second = 2;\n');
  await expect(filesRow(shell, 'linked/second.ts')).toBeVisible();

  await linked.click();
  await expect(linked).toHaveAttribute('aria-expanded', 'false');
  await openInEditor(app, { projectKey: await selectedProjectKey(app), relativePath: 'linked/first.ts' });
  await editorShows(shell, 'export const first = 1;');
  await expect(linked).toHaveAttribute('aria-expanded', 'true');
  await expect(filesRow(shell, 'linked/first.ts')).toHaveAttribute('aria-selected', 'true');

  // the tab's Copy Path names the path the file was opened by, as Files' Copy Path does
  await editorTab(shell, 'first.ts').click({ button: 'right' });
  await chooseMenuItem(app, 'copyPath');
  await expect.poll(() => clipboard.readText(app)).toBe(path.join(home.project, 'linked', 'first.ts'));
});

// VS Code's reveal opens the side bar: the tab menu's Reveal in Files shows a hidden sidebar and leaves the focus overlay.
test('Reveal in Files from the editor tab menu shows a hidden sidebar, opens the Files tab of a folded dock, leaves the focus overlay and focuses the row of the file', async ({ home, launch }) => {
  fs.mkdirSync(path.join(home.project, 'src', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(home.project, 'src', 'deep', 'x.ts'), 'export const x = 1;\n');
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openInEditor(app, { projectKey: await selectedProjectKey(app), relativePath: 'src/deep/x.ts' });
  await editorShows(shell, 'export const x = 1;');
  const row = filesRow(shell, 'src/deep/x.ts');

  // Search is the open tab, so Files is out of sight
  await openTool(shell, 'search');
  await expect(toolPane(shell, 'files')).toBeHidden();
  await shell.getByTestId('toggle-sidebar').click();
  await expect(shell.getByTestId('sidebar')).toHaveAttribute('inert', '');
  await editorTab(shell, 'x.ts').click({ button: 'right' });
  await chooseMenuItem(app, 'revealInFiles');
  await expect(shell.getByTestId('sidebar')).not.toHaveAttribute('inert');
  expect((await shellState(app)).layout.sidebarVisible).toBe(true);
  await expect(toolTab(shell, 'files')).toHaveAttribute('aria-selected', 'true');
  await filesRowFocused(shell, 'src/deep/x.ts');
  await expect(row).toBeInViewport();

  // a folded dock unfolds on Files
  await foldTools(shell).click();
  await expect(toolPane(shell, 'files')).toBeHidden();
  await expect.poll(async () => (await dockLayout(app)).folded).toBe(true);
  await shell.getByTestId('editor-focus-toggle').click();
  await expect(shell.getByTestId('focus-overlay-scrim')).toBeVisible();
  await editorTab(shell, 'x.ts').click({ button: 'right' });
  await chooseMenuItem(app, 'revealInFiles');
  await expect(shell.getByTestId('focus-overlay-scrim')).toHaveCount(0);
  await expect.poll(async () => (await dockLayout(app)).folded).toBe(false);
  await expect(toolPane(shell, 'files')).toBeVisible();
  await filesRowFocused(shell, 'src/deep/x.ts');
});

// Files' place per root, as window-layout.json holds it.
interface SavedFilesPlace {
  readonly expanded: string[];
  readonly focused?: string;
  readonly scrollRows: number;
}

function savedFilesPlaces(home: HermeticHome): Record<string, SavedFilesPlace> {
  const file = path.join(home.userData, 'window-layout.json');
  if (!fs.existsSync(file)) return {};
  return (JSON.parse(fs.readFileSync(file, 'utf8')) as { sidebar?: { files?: Record<string, SavedFilesPlace> } }).sidebar?.files ?? {};
}

const keyOf = async (app: ElectronApplication, fsPath: string): Promise<string> => (await shellState(app)).projects.find((project) => project.fsPath === fsPath)!.key;

async function showProject(app: ElectronApplication, shell: Page, key: string): Promise<void> {
  await projectRow(shell, key).click();
  await expect.poll(async () => (await shellState(app)).selected.projectKey).toBe(key);
}

const treeScrollTop = (shell: Page): Promise<number> => filesTree(shell).evaluate((tree) => tree.scrollTop);

/** A file row of the folder that shows whole in the tree, past its first rows, so a reveal of it moves nothing. */
async function fileRowInView(shell: Page, folder: string): Promise<string> {
  return filesTree(shell).evaluate((tree, dir) => {
    const box = tree.getBoundingClientRect();
    const rows = [...tree.querySelectorAll<HTMLElement>('[data-testid="files-row"]')].filter((row) => {
      const rect = row.getBoundingClientRect();
      return row.dataset.treePath!.startsWith(`${dir}/`) && rect.top >= box.top + rect.height * 2 && rect.bottom <= box.bottom - rect.height * 2;
    });
    return rows[0]!.dataset.treePath!;
  }, folder);
}

test('Files keeps each project\'s expanded folders, scroll and focused row across a switch and a restart, reveals the active file without moving a scroll that shows it, and drops saved folders that are gone or excluded', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(240_000);
  const deep = path.join(home.project, 'src', 'deep');
  fs.mkdirSync(deep, { recursive: true });
  for (let index = 0; index < 60; index++) fs.writeFileSync(path.join(deep, `f${String(index).padStart(2, '0')}.txt`), `${index}\n`);
  for (const folder of ['cache', 'docs']) {
    fs.mkdirSync(path.join(home.project, folder));
    fs.writeFileSync(path.join(home.project, folder, 'note.md'), '# note\n');
  }
  const beta = path.join(home.root, 'beta');
  fs.mkdirSync(path.join(beta, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(beta, 'beta.txt'), 'beta\n');

  let desktop = await launch();
  await openProjectChat(desktop.app, home.project);
  await openProjectChat(desktop.app, beta);
  const alpha = await keyOf(desktop.app, home.project);
  const betaKey = await keyOf(desktop.app, beta);
  let shell = await shellPage(desktop.app);
  await showProject(desktop.app, shell, alpha);
  for (const folder of ['cache', 'docs', 'src', 'src/deep']) {
    await filesRow(shell, folder).click();
    await expect(filesRow(shell, folder)).toHaveAttribute('aria-expanded', 'true');
  }
  await filesRow(shell, 'src/deep').click();
  await filesRow(shell, 'src/deep').click();
  await shell.keyboard.press('ArrowDown');
  await shell.keyboard.press('ArrowDown');
  await filesRowFocused(shell, 'src/deep/f01.txt');
  await filesTree(shell).hover();
  // a few rows, so the rows above stay among those the tree renders
  await shell.mouse.wheel(0, 150);
  await expect.poll(() => savedFilesPlaces(home)[alpha]?.scrollRows ?? 0).toBeGreaterThan(2);
  const left = savedFilesPlaces(home)[alpha]!;
  expect(left).toMatchObject({ expanded: ['cache', 'docs', 'src', 'src/deep'], focused: 'src/deep/f01.txt' });
  const rowHeight = (await filesRow(shell, 'src').boundingBox())?.height ?? 0;
  const scrolled = await treeScrollTop(shell);
  expect(Math.abs(scrolled - left.scrollRows * rowHeight)).toBeLessThan(1);

  const expectPlace = async (page: Page): Promise<void> => {
    for (const folder of ['cache', 'docs', 'src', 'src/deep']) await expect(filesRow(page, folder)).toHaveAttribute('aria-expanded', 'true');
    await expect.poll(() => currentFilesRow(page)).toBe('src/deep/f01.txt');
    await expect.poll(async () => Math.abs(await treeScrollTop(page) - scrolled)).toBeLessThan(1);
  };
  await test.step('switching to another project and back restores the place', async () => {
    await showProject(desktop.app, shell, betaKey);
    await expect(filesRow(shell, 'beta.txt')).toBeVisible();
    await expect(filesRow(shell, 'src')).toHaveCount(0);
    await showProject(desktop.app, shell, alpha);
    await expectPlace(shell);
  });

  await test.step('a restart restores it', async () => {
    await desktop.close();
    desktop = await launch();
    shell = await shellPage(desktop.app);
    await expect.poll(async () => (await shellState(desktop.app)).selected.projectKey, { timeout: 30_000 }).toBe(alpha);
    await expectPlace(shell);
  });

  await test.step('an active editor file of the project is focused after the restore, and a scroll that shows its row stays', async () => {
    const shown = await fileRowInView(shell, 'src/deep');
    await openInEditor(desktop.app, { projectKey: alpha, relativePath: shown });
    await expect(editorTab(shell, path.basename(shown))).toHaveAttribute('aria-selected', 'true');
    await showProject(desktop.app, shell, betaKey);
    await expect(filesRow(shell, 'beta.txt')).toBeVisible();
    await showProject(desktop.app, shell, alpha);
    for (const folder of ['cache', 'docs', 'src', 'src/deep']) await expect(filesRow(shell, folder)).toHaveAttribute('aria-expanded', 'true');
    await expect.poll(() => currentFilesRow(shell)).toBe(shown);
    await expect(filesRow(shell, shown)).toHaveAttribute('aria-selected', 'true');
    expect(Math.abs(await treeScrollTop(shell) - scrolled)).toBeLessThan(1);
  });

  await test.step('a saved folder deleted on disk and one files.exclude hides are dropped from the tree and the file', async () => {
    await showProject(desktop.app, shell, betaKey);
    await expect(filesRow(shell, 'docs')).toBeVisible();
    fs.rmSync(path.join(home.project, 'cache'), { recursive: true });
    writeUserSettings(home, { 'damocles.desktop.files.exclude': { '**/docs': true } });
    // main applies the exclude when its settings watch fires; a folder hidden while alpha shows stays expanded, so alpha waits for it
    await expect(filesRow(shell, 'docs')).toHaveCount(0);
    await showProject(desktop.app, shell, alpha);
    await expect(filesRow(shell, 'src/deep')).toHaveAttribute('aria-expanded', 'true');
    await expect(filesRow(shell, 'docs')).toHaveCount(0);
    await expect(filesRow(shell, 'cache')).toHaveCount(0);
    await expect.poll(() => savedFilesPlaces(home)[alpha]?.expanded).toEqual(['src', 'src/deep']);
  });
});

// The view state window-layout.json holds in its sidebar, by key.
interface SavedViews {
  readonly search: Record<string, { readonly pattern: string }>;
  readonly repositories: Record<string, readonly string[]>;
  readonly graph: Record<string, unknown>;
  readonly chatView: { readonly folded: Record<string, readonly string[]> };
  readonly files: Record<string, SavedFilesPlace>;
  readonly sidebarWidth: number;
}

function savedViews(home: HermeticHome): SavedViews {
  return (JSON.parse(fs.readFileSync(path.join(home.userData, 'window-layout.json'), 'utf8')) as { sidebar: SavedViews }).sidebar;
}

// What window-layout.json keeps of one project: its Search pattern, Repositories rows and folded groups, and the Files places
// and Graph choices of the given roots.
function viewsOf(home: HermeticHome, projectKey: string, roots: { readonly files: readonly string[]; readonly graph: readonly string[] }) {
  const views = savedViews(home);
  return {
    search: views.search[projectKey]?.pattern,
    repositories: views.repositories[projectKey],
    folded: views.chatView.folded[projectKey],
    files: roots.files.map((root) => views.files[root]?.expanded),
    graph: roots.graph.map((root) => views.graph[root]),
  };
}

// The Search view's state as the section saves it.
const SEARCH_VIEW = {
  pattern: '', isRegex: false, matchCase: false, wholeWord: false, useExcludeSettingsAndIgnoreFiles: true, replaceOpen: false, include: '', exclude: '',
  onlyOpenEditors: false, preserveCase: false, detailsOpen: false, viewMode: 'list' as const, history: { query: [], replace: [], include: [], exclude: [] }, replaceText: '',
};
const ROWS = ['["group","","tags"]'];

test('a chat worktree keeps its own Files place apart from its project folder\'s; a Locate keeps every saved view of the project and its worktree under the new key, and Remove project forgets them, another project\'s staying and the sidebar\'s width not reset', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(480_000);
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'), { files: { 'src/x/a.ts': 'export const a = 1;\n', 'lib/b.ts': 'export const b = 1;\n' } });
  const other = path.join(home.root, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'o.txt'), 'o\n');
  await withStub(home, { 'damocles.dangerouslySkipPermissions': true }, async (stub) => {
    stub.replies.push({ chunks: ['Worktree ready'] });
    let desktop = await launch();
    await openProjectChat(desktop.app, other);
    await openProjectChat(desktop.app, repo.project);
    const key = await keyOf(desktop.app, repo.project);
    const otherKey = await keyOf(desktop.app, other);
    const tab = await optIn(desktop.app);
    await send(tab, 'Work in a worktree');
    await expect(tab.getByText('Worktree ready')).toBeVisible({ timeout: 60_000 });
    const [record] = liveRecords(home);
    const worktree = rootKey({ projectKey: key, worktreeId: record!.id });
    const shell = await shellPage(desktop.app);
    const show = (folder: 'project' | 'worktree') => shell.evaluate((request) => window.damoclesShell!.showFolder(request), { projectKey: key, show: folder });

    await expect(filesChip(shell)).toHaveAttribute('data-shown', 'worktree');
    for (const folder of ['src', 'src/x']) {
      await filesRow(shell, folder).click();
      await expect(filesRow(shell, folder)).toHaveAttribute('aria-expanded', 'true');
    }
    await show('project');
    await expect(filesChip(shell)).toHaveAttribute('data-shown', 'project');
    await expect(filesRow(shell, 'src')).toHaveAttribute('aria-expanded', 'false');
    await filesRow(shell, 'lib').click();
    await expect(filesRow(shell, 'lib')).toHaveAttribute('aria-expanded', 'true');
    await show('worktree');
    await expect(filesChip(shell)).toHaveAttribute('data-shown', 'worktree');
    await expect(filesRow(shell, 'src/x')).toHaveAttribute('aria-expanded', 'true');
    await expect(filesRow(shell, 'lib')).toHaveAttribute('aria-expanded', 'false');
    await expect.poll(() => [savedFilesPlaces(home)[key]?.expanded, savedFilesPlaces(home)[worktree]?.expanded]).toEqual([['lib'], ['src', 'src/x']]);

    // The other kinds, one key a save as the sections save them, for both projects and the worktree's repository.
    const saves: ShellViewStateSave[] = [
      ...[key, otherKey].flatMap((projectKey): ShellViewStateSave[] => [
        { kind: 'search', key: projectKey, revision: 0, state: { ...SEARCH_VIEW, pattern: `needle ${projectKey}` } },
        { kind: 'repositories', key: projectKey, revision: 0, rows: ROWS },
        { kind: 'folded', key: projectKey, revision: 0, groups: ['project'] },
      ]),
      ...[repo.project, record!.worktreeRoot, other].map((root): ShellViewStateSave => ({ kind: 'graph', key: root, revision: 0, choice: 'all' })),
      { kind: 'files', key: otherKey, revision: 0, state: { expanded: [], focused: 'o.txt', scrollRows: 0 } },
    ];
    await shell.evaluate((each) => {
      for (const save of each) window.damoclesShell!.saveViewState(save);
    }, saves);
    const otherViews = { search: `needle ${otherKey}`, repositories: ROWS, folded: ['project'], files: [[]], graph: ['all'] };
    await expect.poll(() => viewsOf(home, key, { files: [key, worktree], graph: [repo.project, record!.worktreeRoot] }))
      .toEqual({ search: `needle ${key}`, repositories: ROWS, folded: ['project'], files: [['lib'], ['src', 'src/x']], graph: ['all', 'all'] });
    await expect.poll(() => viewsOf(home, otherKey, { files: [otherKey], graph: [other] })).toEqual(otherViews);
    await desktop.close();

    const moved = `${repo.root}-moved`;
    fs.renameSync(repo.root, moved);
    desktop = await launch();
    await answerDialogs(desktop.app, { [TRUST_PROMPT]: 'Trust Folder', '\'s chats to ': 'Move Chats' });
    const relaunched = await readyShell(desktop.app);
    await expect.poll(async () => (await shellState(desktop.app)).projects.find((project) => project.key === key)?.presence, { timeout: 30_000 }).toBe('missing');
    await answerOpenDialog(desktop.app, moved);
    await projectRow(relaunched, key).click({ button: 'right' });
    await chooseMenuItem(desktop.app, 'locate');
    await expect.poll(async () => {
      const project = (await shellState(desktop.app)).projects.find((candidate) => candidate.fsPath === moved);
      return project !== undefined && project.presence === undefined && project.relocation === undefined;
    }, { timeout: 120_000 }).toBe(true);
    const movedKey = await keyOf(desktop.app, moved);
    const movedWorktree = rootKey({ projectKey: movedKey, worktreeId: record!.id });
    const [movedRecord] = liveRecords(home);
    const movedRoots = { files: [movedKey, movedWorktree], graph: [moved, movedRecord!.worktreeRoot] };
    await expect.poll(() => viewsOf(home, movedKey, movedRoots), { timeout: 30_000 })
      .toEqual({ search: `needle ${key}`, repositories: ROWS, folded: ['project'], files: [['lib'], ['src', 'src/x']], graph: ['all', 'all'] });
    expect(viewsOf(home, key, { files: [key, worktree], graph: [repo.project] })).toEqual({ search: undefined, repositories: undefined, folded: undefined, files: [undefined, undefined], graph: [undefined] });
    expect(viewsOf(home, otherKey, { files: [otherKey], graph: [other] })).toEqual(otherViews);

    // Remove project while the sidebar's sash is being dragged: the drag goes on from where it was, and no size resets.
    await showProject(desktop.app, relaunched, otherKey);
    const sash = relaunched.getByTestId('sidebar-sash');
    const box = (await sash.boundingBox())!;
    const before = Number(await sash.getAttribute('aria-valuenow'));
    const at = (dx: number) => relaunched.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2);
    await at(0);
    await relaunched.mouse.down();
    await at(20);
    await expect(sash).toHaveAttribute('aria-valuenow', String(before + 20));
    expect(await relaunched.evaluate((projectKey) => window.damoclesShell!.removeProject(projectKey), movedKey)).toEqual({ ok: true, removed: true });
    await expect.poll(async () => (await shellState(desktop.app)).projects.some((project) => project.key === movedKey)).toBe(false);
    await expect(sash).toHaveAttribute('aria-valuenow', String(before + 20));
    await at(40);
    await relaunched.mouse.up();
    await expect(sash).toHaveAttribute('aria-valuenow', String(before + 40));
    await expect.poll(() => Math.round(savedViews(home).sidebarWidth)).toBe(before + 40);

    await expect.poll(() => viewsOf(home, movedKey, movedRoots), { timeout: 30_000 })
      .toEqual({ search: undefined, repositories: undefined, folded: undefined, files: [undefined, undefined], graph: [undefined, undefined] });
    expect(viewsOf(home, otherKey, { files: [otherKey], graph: [other] })).toEqual(otherViews);
    expect(Object.keys(savedFilesPlaces(home))).toEqual([otherKey]);
  });
});

// Multi-selection (design S1, S2, S3, S6). Every file a test deletes is one it wrote into its own temp project.

const selectedRows = (shell: Page): Promise<string[]> =>
  filesTree(shell).locator('[role="treeitem"][aria-selected="true"]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-tree-path')!));
const pageTextSelection = (shell: Page): Promise<string> => shell.evaluate(() => window.getSelection()?.toString() ?? '');

async function openFiles(launch: DesktopFixtures['launch'], home: HermeticHome, width: number = PORTABLE_CONTENT_SIZE.width, hooks = false) {
  const { app } = await launch(hooks ? HOOKS : {});
  await openProjectChat(app, home.project);
  await setContentWidth(app, width);
  return { app, shell: await shellPage(app), overlay: await overlayPage(app) };
}

// A plain click opens the file and its editor takes focus; the tree takes it back, on that row, for the keys that follow.
async function clickedFile(shell: Page, treePath: string): Promise<void> {
  await expect(editorTab(shell, path.posix.basename(treePath))).toHaveAttribute('aria-selected', 'true');
  await expect(codeEditor(shell).locator('.monaco-editor')).toHaveClass(/focused/);
  await filesTree(shell).focus();
  await filesRowFocused(shell, treePath);
}

async function clickFile(shell: Page, treePath: string): Promise<void> {
  await filesRow(shell, treePath).click();
  await clickedFile(shell, treePath);
}

// the journeys run at the window's 900 px minimum in place of the design's 768, and at 1280
for (const width of [900, 1280]) {
  test(`S1 Files selection journey at ${width} px`, async ({ home, launch }) => {
    writeTree(home.project, ['components/FileIcon.vue', 'shared/file-drag.ts', 'notes.txt']);
    const { shell } = await openFiles(launch, home, width);
    const item = (name: string) => shell.getByRole('treeitem', { name, exact: true });
    const tab = shell.getByRole('tab', { name: 'FileIcon.vue', exact: true });
    await item('components').click();
    await expect(item('FileIcon.vue')).toBeVisible();
    await item('FileIcon.vue').click();
    await expect(tab).toBeVisible();
    await item('components').click();
    await expect(item('FileIcon.vue')).toBeHidden();
    // Files follows a change of the active editor, so another file is active before the tab is clicked
    await item('notes.txt').click();
    await expect(shell.getByRole('tab', { name: 'notes.txt', exact: true })).toBeVisible();
    await tab.click();
    await expect(item('FileIcon.vue')).toBeVisible();
    await expect(item('FileIcon.vue')).toHaveAttribute('aria-selected', 'true');
    await focusFilesRow(shell, 'shared');
    await shell.keyboard.press('ArrowRight');
    await expect(item('file-drag.ts')).toBeVisible();
    await shell.keyboard.press('ArrowLeft');
    await expect(item('file-drag.ts')).toBeHidden();
  });

  test(`S2 the menu on several Files rows, journey at ${width} px`, async ({ home, launch }) => {
    const entries = ['src/shell/components/FileIcon.vue', 'src/shell/files-tree.ts', 'src/shell/i18n.ts', 'src/shell/style.css'];
    writeTree(home.project, entries);
    const { shell, overlay } = await openFiles(launch, home, width);
    await filesRow(shell, 'src').click();
    await filesRow(shell, 'src/shell').click();
    await filesRow(shell, 'src/shell/components').click();
    for (const name of ['files-tree.ts', 'i18n.ts', 'style.css']) await filesRow(shell, `src/shell/${name}`).click({ modifiers: ['ControlOrMeta'] });
    await filesRow(shell, 'src/shell/i18n.ts').click({ button: 'right' });

    await expect(overlay.getByRole('menu', { name: 'Actions for 4 items', exact: true })).toBeVisible();
    await expect(overlay.getByTestId('overlay-menu-caption')).toHaveText('4 items in src/shell');
    await expect(overlay.getByRole('menuitem', { name: 'Mention 3 files in chat' })).toBeVisible();
    await expect(overlay.getByRole('menuitem', { name: 'Rename' })).toBeHidden();
    await overlay.getByRole('menuitem', { name: 'Delete' }).click();
    const question = overlay.getByRole('alertdialog', { name: 'Are you sure you want to delete the following 4 files and folders and their contents?' });
    await expect(question).toBeVisible();
    await expect(overlay.getByText('src/shell/components/', { exact: true })).toBeVisible();
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(question).toBeHidden();
    expect(exists(home.project, entries)).toEqual([true, true, true, true]);
  });

  test(`S3 one question deletes several Files rows, journey at ${width} px`, async ({ home, launch }) => {
    // 3 folders and 8 files: the preview lists 7, then "and 4 more"
    const entries = ['batch/d1/', 'batch/d2/', 'batch/d3/', ...Array.from({ length: 8 }, (_, index) => `batch/f${index}.txt`)];
    writeTree(home.project, [...entries, 'batch/d1/inner.txt', 'kept.txt']);
    const { app, shell, overlay } = await openFiles(launch, home, width);
    await filesRow(shell, 'batch').click();
    await filesRow(shell, 'batch/d1').click({ modifiers: ['ControlOrMeta'] });
    await filesRow(shell, 'batch/f7.txt').click({ modifiers: ['Shift'] });
    expect(await selectedRows(shell)).toEqual(entries.map((entry) => entry.replace(/\/$/, '')));
    await shell.keyboard.press('Delete');

    const question = overlay.getByRole('alertdialog', { name: 'Are you sure you want to delete the following 11 files and folders and their contents?' });
    await expect(question).toBeVisible();
    await expect(overlay.getByText('and 4 more', { exact: true })).toBeVisible();
    // the 8 lines a preview takes at most fit whole, with nothing to scroll
    expect(await overlay.getByTestId('overlay-message-preview').evaluate((box) => box.scrollHeight - box.clientHeight)).toBe(0);
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).press('Tab');
    await expect(overlay.getByRole('button', { name: 'Move to Trash', exact: true })).toBeFocused();
    await overlay.getByRole('button', { name: 'Cancel', exact: true }).click();
    // main hears the answer once the question has left, and until then no other delete asks
    await overlayClosed(app);
    // the design's "Cancelled: nothing was deleted." is the prototype's review note; the app shows the files still there
    expect(exists(home.project, entries)).toEqual(entries.map(() => true));
    expect(await selectedRows(shell)).toHaveLength(11);

    // moving onto another of the rows keeps the selection, so Delete asks about all of them again
    await focusFilesRow(shell, 'batch/f0.txt');
    expect(await selectedRows(shell)).toHaveLength(11);
    await shell.keyboard.press('Delete');
    await question.getByRole('button', { name: 'Move to Trash', exact: true }).click();
    await expect.poll(() => exists(home.project, entries)).toEqual(entries.map(() => false));
    await expect(filesTree(shell).locator('[data-tree-path^="batch/"]')).toHaveCount(0);
    expect(exists(home.project, ['batch', 'kept.txt'])).toEqual([true, true]);
  });

  test(`S6 one summary for the entries Files could not delete, journey at ${width} px`, async ({ home, launch }) => {
    // dist and src/shell/style.css fail; nine more files move to the trash
    const shellFiles = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'].map((name) => `src/shell/${name}.ts`);
    writeTree(home.project, ['dist/out.js', ...shellFiles, 'src/shell/style.css']);
    const { app, shell, overlay } = await openFiles(launch, home, width, true);
    await failFiles(app, { trash: 'permission denied', names: ['style.css', 'dist'] });
    await filesRow(shell, 'src').click();
    await filesRow(shell, 'src/shell').click();
    await filesRow(shell, 'dist').click();
    await filesRow(shell, 'src/shell/a.ts').click({ modifiers: ['ControlOrMeta'] });
    await filesRow(shell, 'src/shell/style.css').click({ modifiers: ['Shift'] });
    expect(await selectedRows(shell)).toHaveLength(11);
    await shell.keyboard.press('Delete');
    const dialog = overlay.getByRole('alertdialog');
    await dialog.getByRole('button', { name: 'Move to Trash', exact: true }).click();
    await expect(dialog).toContainText('2 of 11 items could not be moved to the trash. Do you want to delete them permanently instead?');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();

    const popup = await popupPage(app);
    await expect(popup.getByRole('region', { name: 'Notifications', exact: true })).toContainText('Damocles could not delete 2 of 11 items.');
    await expect(popupToasts(popup).filter({ hasText: 'Damocles could not delete' })).toContainText('Warning');
    await popup.getByRole('button', { name: 'Show details', exact: true }).click();
    // MessageDialog's name starts with its severity ("Information"), which the design's journey leaves out
    const details = overlay.getByRole('alertdialog', { name: /^Information Damocles could not delete 2 of 11 items\.$/ });
    await expect(details).toBeVisible();
    await expect(details).toContainText('The other 9 are in the trash.');
    await expect(overlay.getByText('src/shell/style.css: permission denied', { exact: true })).toBeVisible();
    await expect(overlay.getByText('dist/: permission denied', { exact: true })).toBeVisible();
    await overlay.getByRole('button', { name: 'OK', exact: true }).click();
    await expect(details).toBeHidden();
    expect(exists(home.project, ['dist', 'src/shell/style.css', ...shellFiles])).toEqual([true, true, ...shellFiles.map(() => false)]);
  });
}

test('S1 Ctrl+click adds and removes a row, Shift+click and Shift+Arrow select a range from the anchor, and none of them opens a file', async ({ home, launch }) => {
  writeTree(home.project, ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']);
  const { app, shell } = await openFiles(launch, home);
  await clickFile(shell, 'a.txt');
  await filesRow(shell, 'c.txt').click({ modifiers: ['ControlOrMeta'] });
  expect(await selectedRows(shell)).toEqual(['a.txt', 'c.txt']);
  await filesRow(shell, 'a.txt').click({ modifiers: ['ControlOrMeta'] });
  expect(await selectedRows(shell)).toEqual(['c.txt']);
  await filesRow(shell, 'e.txt').click({ modifiers: ['Shift'] });
  expect(await selectedRows(shell)).toEqual(['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']);
  await expect(shell.getByTestId('files-live')).toHaveText('5 items selected');
  await clickFile(shell, 'b.txt');
  await shell.keyboard.press('Shift+ArrowDown');
  await shell.keyboard.press('Shift+ArrowDown');
  expect(await selectedRows(shell)).toEqual(['b.txt', 'c.txt', 'd.txt']);
  await filesRowFocused(shell, 'd.txt');
  await shell.keyboard.press('Shift+ArrowUp');
  expect(await selectedRows(shell)).toEqual(['b.txt', 'c.txt']);
  // only the plain clicks opened files
  await expect.poll(async () => (await activeTab(app))?.title).toBe('b.txt');
  await expect(editorTab(shell, 'c.txt')).toHaveCount(0);
  await expect(editorTab(shell, 'e.txt')).toHaveCount(0);
});

test('S1 Ctrl+A selects every shown row, and so does the Edit menu\'s Select All while Files has focus, with no page text selected', async ({ home, launch }) => {
  writeTree(home.project, ['src/x.ts', 'a.txt', 'b.txt']);
  const { app, shell } = await openFiles(launch, home);
  await filesRow(shell, 'src').click();
  await clickFile(shell, 'a.txt');
  await shell.keyboard.press('ControlOrMeta+A');
  expect(await selectedRows(shell)).toEqual(['src', 'src/x.ts', 'a.txt', 'b.txt']);
  await expect(shell.getByTestId('files-live')).toHaveText('4 items selected');
  expect(await pageTextSelection(shell)).toBe('');

  await clickFile(shell, 'b.txt');
  expect(await selectedRows(shell)).toEqual(['b.txt']);
  // the Edit menu's role selectAll runs this
  await onMainWindow(app, ({ window }) => window.webContents.selectAll());
  await expect.poll(() => selectedRows(shell)).toEqual(['src', 'src/x.ts', 'a.txt', 'b.txt']);
  expect(await pageTextSelection(shell)).toBe('');
});

test('S1 Ctrl+Space and Ctrl+Shift+Enter (Cmd+Shift+Enter on macOS) add the focused row to the selection or take it out', async ({ home, launch }) => {
  writeTree(home.project, ['a.txt', 'b.txt', 'c.txt']);
  const { shell } = await openFiles(launch, home);
  await clickFile(shell, 'a.txt');
  await shell.keyboard.press('ArrowDown');
  await shell.keyboard.press('Control+Space');
  expect(await selectedRows(shell)).toEqual(['a.txt', 'b.txt']);
  await shell.keyboard.press('ArrowDown');
  await shell.keyboard.press('ControlOrMeta+Shift+Enter');
  expect(await selectedRows(shell)).toEqual(['a.txt', 'b.txt', 'c.txt']);
  await shell.keyboard.press('ArrowUp');
  await shell.keyboard.press('Control+Space');
  expect(await selectedRows(shell)).toEqual(['a.txt', 'c.txt']);
  await shell.keyboard.press('ControlOrMeta+Shift+Enter');
  expect(await selectedRows(shell)).toEqual(['a.txt', 'b.txt', 'c.txt']);
});

test('S1 Escape clears a cut first, then the selection, and says so', async ({ clipboard: _clipboard, home, launch }) => {
  writeTree(home.project, ['a.txt', 'b.txt']);
  const { shell } = await openFiles(launch, home);
  await clickFile(shell, 'a.txt');
  await filesRow(shell, 'b.txt').click({ modifiers: ['ControlOrMeta'] });
  await shell.keyboard.press('ControlOrMeta+X');
  await expect(filesRow(shell, 'b.txt')).toHaveAttribute('data-cut', 'true');
  await shell.keyboard.press('Escape');
  await expect(filesRow(shell, 'b.txt')).not.toHaveAttribute('data-cut');
  expect(await selectedRows(shell)).toEqual(['a.txt', 'b.txt']);
  await shell.keyboard.press('Escape');
  expect(await selectedRows(shell)).toEqual([]);
  await expect(shell.getByTestId('files-live')).toHaveText('Selection cleared');
});

test('S1 a press on a selected row leaves the selection until its click, a Shift+click after Escape starts at the row that was current, and a click on the tree\'s empty space clears the selection', async ({ foreground: _foreground, home, launch }) => {
  writeTree(home.project, ['a.txt', 'b.txt', 'c.txt', 'd.txt']);
  const { shell } = await openFiles(launch, home);
  await clickFile(shell, 'b.txt');
  await filesRow(shell, 'c.txt').click({ modifiers: ['ControlOrMeta'] });
  await filesRow(shell, 'b.txt').hover();
  await shell.mouse.down();
  await filesRowFocused(shell, 'b.txt');
  expect(await selectedRows(shell)).toEqual(['b.txt', 'c.txt']);
  await shell.mouse.up();
  await clickedFile(shell, 'b.txt');
  expect(await selectedRows(shell)).toEqual(['b.txt']);

  await shell.keyboard.press('Escape');
  expect(await selectedRows(shell)).toEqual([]);
  await filesRow(shell, 'd.txt').click({ modifiers: ['Shift'] });
  expect(await selectedRows(shell)).toEqual(['b.txt', 'c.txt', 'd.txt']);
  await filesRowFocused(shell, 'd.txt');

  const tree = (await filesTree(shell).boundingBox())!;
  await filesTree(shell).click({ position: { x: tree.width / 2, y: tree.height - 8 } });
  expect(await selectedRows(shell)).toEqual([]);
  await expect(filesTree(shell)).toBeFocused();
  expect(await currentFilesRow(shell)).toBeNull();
  await shell.keyboard.press('Shift+ArrowDown');
  await shell.keyboard.press('Shift+ArrowDown');
  expect(await selectedRows(shell)).toEqual(['a.txt', 'b.txt']);
});

test('S1 and S2 a right-click or Shift+F10 on the selection opens its menu, and a right-click outside it opens that row\'s own menu', async ({ home, launch }) => {
  writeTree(home.project, ['a.txt', 'b.txt', 'c.txt']);
  const { shell, overlay } = await openFiles(launch, home);
  await clickFile(shell, 'a.txt');
  await filesRow(shell, 'b.txt').click({ modifiers: ['ControlOrMeta'] });
  await filesRow(shell, 'b.txt').click({ button: 'right' });
  await expect(overlay.getByRole('menu', { name: 'Actions for 2 items' })).toBeVisible();
  await expect(overlay.getByTestId('overlay-menu-caption')).toHaveText(`2 items in ${path.basename(home.project)}`);
  expect(await overlayMenu(overlay).locator('[data-menu-item]').allTextContents()).toEqual([
    'Mention 2 files in chatDrag', `Cut${clipboardKey('X')}`, `Copy${clipboardKey('C')}`, `Paste${clipboardKey('V')}`, `Delete${DELETE_KEY}`, 'Copy path', 'Copy relative path',
  ]);
  await overlay.keyboard.press('Escape');
  await expect(overlayMenu(overlay)).toBeHidden();

  await focusFilesRow(shell, 'a.txt');
  await shell.keyboard.press('Shift+F10');
  await expect(overlay.getByRole('menu', { name: 'Actions for 2 items' })).toBeVisible();
  await overlay.keyboard.press('Escape');
  await expect(overlayMenu(overlay)).toBeHidden();

  await filesRow(shell, 'c.txt').click({ button: 'right' });
  await expect(overlay.getByTestId('overlay-menu-caption')).toHaveText('c.txt');
  await expect(menuItem(overlay, 'rename')).toBeVisible();
  await overlay.keyboard.press('Escape');
  expect(await selectedRows(shell)).toEqual(['a.txt', 'b.txt']);
});

test('S2 Copy relative path and Copy path put one line per selected row on the clipboard in tree order, and a row outside the selection copies itself alone', async ({ clipboard, home, launch }) => {
  writeTree(home.project, ['docs/a.md', 'a.txt', 'b.txt', 'c.txt']);
  const { app, shell } = await openFiles(launch, home);
  // selected bottom to top; the lines follow the tree
  await clickFile(shell, 'b.txt');
  await filesRow(shell, 'docs').click({ modifiers: ['ControlOrMeta'] });
  await filesRow(shell, 'b.txt').click({ button: 'right' });
  await chooseMenuItem(app, 'copyRelativePath');
  await expect.poll(() => clipboard.readText(app)).toBe(`docs${os.EOL}b.txt`);
  await filesRow(shell, 'docs').click({ button: 'right' });
  await chooseMenuItem(app, 'copyPath');
  await expect.poll(() => clipboard.readText(app)).toBe(`${path.join(home.project, 'docs')}${os.EOL}${path.join(home.project, 'b.txt')}`);

  await filesRow(shell, 'c.txt').click({ button: 'right' });
  await expect((await overlayPage(app)).getByTestId('overlay-menu-caption')).toHaveText('c.txt');
  await chooseMenuItem(app, 'copyRelativePath');
  await expect.poll(() => clipboard.readText(app)).toBe('c.txt');
  expect(await selectedRows(shell)).toEqual(['docs', 'b.txt']);
});

test('S2 Mention adds the selected files to the composer in tree order without the folder, files that are gone share one warning, and more than 10,000 are refused with one', async ({ home, launch }) => {
  writeTree(home.project, ['lib/x.ts', 'a.ts', 'b.ts', 'c.ts']);
  const { app, chat, shell } = await openFilesAndChat(launch, home);
  await recordToasts(app);
  await filesRow(shell, 'c.ts').click({ modifiers: ['ControlOrMeta'] });
  await filesRow(shell, 'a.ts').click({ modifiers: ['ControlOrMeta'] });
  await filesRow(shell, 'lib').click({ modifiers: ['ControlOrMeta'] });
  await filesRow(shell, 'c.ts').click({ button: 'right' });
  await expect(menuItem(await overlayPage(app), 'mention')).toHaveText('Mention 2 files in chatDrag');
  await chooseMenuItem(app, 'mention');
  await expect(chatInput(chat)).toHaveValue('@a.ts @c.ts ');
  await chatInput(chat).fill('');

  const projectKey = await selectedProjectKey(app);
  const mention = (relativePaths: readonly string[]): Promise<void> => shell.evaluate((files) => window.damoclesShell!.mentionFiles(files), { projectKey, relativePaths });
  const warned = async (): Promise<string[]> => (await recordedToasts(app)).map((toast) => toast.message);
  await mention(['b.ts', 'gone-1.ts', 'gone-2.ts', 'a.ts']);
  await expect(chatInput(chat)).toHaveValue('@b.ts @a.ts ');
  await expect.poll(warned).toEqual(['2 files no longer exist.']);
  await mention(Array.from({ length: 10_001 }, (_, index) => `f${index}.ts`));
  await expect.poll(warned).toEqual(['2 files no longer exist.', 'Damocles mentions at most 10000 files at a time. Select fewer files.']);
  await expect(chatInput(chat)).toHaveValue('@b.ts @a.ts ');
});

test('S2 the arrow keys, Home and End move through the menu of a selection past its separators, and Enter picks', async ({ foreground: _foreground, home, launch }) => {
  writeTree(home.project, ['a.txt', 'b.txt']);
  const { shell, overlay } = await openFiles(launch, home);
  await clickFile(shell, 'a.txt');
  await filesRow(shell, 'b.txt').click({ modifiers: ['ControlOrMeta'] });
  // main leaves Cut, Copy and Paste out of a menu opened by input it did not observe, as a CDP key is
  await filesRow(shell, 'b.txt').click({ button: 'right' });
  await expect(overlay.getByRole('menu', { name: 'Actions for 2 items' })).toBeVisible();
  for (const [key, itemId] of [['End', 'copyRelativePath'], ['ArrowUp', 'copyPath'], ['ArrowUp', 'delete'], ['Home', 'mention'], ['ArrowDown', 'cut'], ['ArrowDown', 'copy'], ['ArrowDown', 'paste'], ['ArrowDown', 'delete']] as const) {
    await overlay.keyboard.press(key);
    await expect.poll(() => focusedMenuItem(overlay), { message: `${key} to ${itemId}` }).toBe(itemId);
  }
  await overlay.keyboard.press('Enter');
  const question = overlay.getByRole('alertdialog', { name: 'Are you sure you want to delete the following 2 files?' });
  await expect(question).toBeVisible();
  await overlay.keyboard.press('Escape');
  await expect(question).toBeHidden();
  expect(exists(home.project, ['a.txt', 'b.txt'])).toEqual([true, true]);
});

test('S2 Cut and Copy picked from the menu of a selection take every selected row, and Paste from a folder\'s menu brings them all', async ({ clipboard: _clipboard, home, launch }) => {
  writeTree(home.project, ['lib/', 'out/', 'a.txt', 'b.txt']);
  const { app, shell } = await openFiles(launch, home);
  await clickFile(shell, 'a.txt');
  await filesRow(shell, 'b.txt').click({ modifiers: ['ControlOrMeta'] });
  const dimmed = filesTree(shell).locator('[data-cut]');
  const pick = async (treePath: string, itemId: string): Promise<void> => {
    await filesRow(shell, treePath).click({ button: 'right' });
    await chooseMenuItem(app, itemId);
  };
  await pick('b.txt', 'cut');
  await expect(dimmed).toHaveCount(2);
  // the pick runs once the overlay closed; the cut it replaces going undimmed tells that it did
  await pick('b.txt', 'copy');
  await expect(dimmed).toHaveCount(0);
  await pick('out', 'paste');
  await expect.poll(() => exists(home.project, ['out/a.txt', 'out/b.txt', 'a.txt', 'b.txt'])).toEqual([true, true, true, true]);

  await pick('a.txt', 'cut');
  await expect(dimmed).toHaveCount(2);
  await pick('lib', 'paste');
  await expect.poll(() => exists(home.project, ['lib/a.txt', 'lib/b.txt', 'a.txt', 'b.txt'])).toEqual([true, true, false, false]);
  await expect(dimmed).toHaveCount(0);
});

test('S2 Cut and Paste picked from a menu act on the rows it opened on, though the active editor changed while it was open', async ({ clipboard: _clipboard, home, launch }) => {
  writeTree(home.project, ['out/', 'a.txt', 'b.txt', 'c.txt']);
  const { app, shell, overlay } = await openFiles(launch, home);
  const projectKey = await selectedProjectKey(app);
  const pick = async (treePath: string, itemId: string, shown: string): Promise<void> => {
    await filesRow(shell, treePath).click({ button: 'right' });
    await expect(overlayMenu(overlay)).toBeVisible();
    await openInEditor(app, { projectKey, relativePath: shown, preserveFocus: true });
    await expect.poll(() => currentFilesRow(shell)).toBe(shown);
    await chooseMenuItem(app, itemId);
  };
  await clickFile(shell, 'a.txt');
  await filesRow(shell, 'b.txt').click({ modifiers: ['ControlOrMeta'] });
  await pick('b.txt', 'cut', 'c.txt');
  await expect.poll(() => filesTree(shell).locator('[data-cut]').evaluateAll((rows) => rows.map((row) => row.getAttribute('data-tree-path')))).toEqual(['a.txt', 'b.txt']);
  await pick('out', 'paste', 'a.txt');
  await expect.poll(() => exists(home.project, ['out/a.txt', 'out/b.txt', 'a.txt', 'b.txt', 'c.txt'])).toEqual([true, true, false, false, true]);
});

test('S2 the menu of folders alone offers no Mention, and a local project no Download', async ({ home, launch }) => {
  writeTree(home.project, ['docs/', 'lib/', 'a.txt']);
  const { shell, overlay } = await openFiles(launch, home);
  await filesRow(shell, 'docs').click();
  await filesRow(shell, 'lib').click({ modifiers: ['ControlOrMeta'] });
  await filesRow(shell, 'lib').click({ button: 'right' });
  await expect(overlay.getByRole('menu', { name: 'Actions for 2 items' })).toBeVisible();
  expect(await overlayMenu(overlay).locator('[data-menu-item]').evaluateAll((items) => items.map((item) => item.getAttribute('data-item-id')))).toEqual(['cut', 'copy', 'paste', 'delete', 'copyPath', 'copyRelativePath']);
  await overlay.keyboard.press('Escape');
  await expect(overlayMenu(overlay)).toBeHidden();
});

test('S1 and S3 Delete asks once for the selection, Escape cancels the question, and Delete on a row outside the selection asks about that row only', async ({ home, launch }) => {
  writeTree(home.project, ['a.txt', 'b.txt', 'c.txt']);
  const { app, shell, overlay } = await openFiles(launch, home);
  await clickFile(shell, 'a.txt');
  await filesRow(shell, 'b.txt').click({ modifiers: ['ControlOrMeta'] });
  await shell.keyboard.press('Delete');
  const both = overlay.getByRole('alertdialog', { name: 'Are you sure you want to delete the following 2 files?' });
  await expect(both).toBeVisible();
  await dismiss(app, overlay, both);
  expect(exists(home.project, ['a.txt', 'b.txt'])).toEqual([true, true]);
  expect(await selectedRows(shell)).toEqual(['a.txt', 'b.txt']);

  await focusFilesRow(shell, 'c.txt');
  await shell.keyboard.press('Delete');
  const one = overlay.getByRole('alertdialog', { name: "Are you sure you want to delete 'c.txt'?" });
  await expect(one).toBeVisible();
  await one.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect.poll(() => exists(home.project, ['a.txt', 'b.txt', 'c.txt'])).toEqual([true, true, false]);
  expect(await selectedRows(shell)).toEqual(['a.txt', 'b.txt']);
});

test('S3 Cmd+Backspace on macOS asks about the selected rows, naming their count, then moves them to the trash', async ({ foreground: _foreground, home, launch }) => {
  test.skip(process.platform !== 'darwin', 'Cmd+Backspace deletes in Files on macOS alone; elsewhere the Delete tests cover the same question');
  writeTree(home.project, ['a.txt', 'b.txt', 'c.txt']);
  const { app, shell, overlay } = await openFiles(launch, home);
  await clickFile(shell, 'a.txt');
  await filesRow(shell, 'b.txt').click({ modifiers: ['ControlOrMeta'] });
  expect(await selectedRows(shell)).toEqual(['a.txt', 'b.txt']);
  await pressKeys(app, '/shell/', 'Backspace', [PRIMARY]);
  const question = overlay.getByRole('alertdialog', { name: 'Are you sure you want to delete the following 2 files?' });
  await expect(question).toBeVisible();
  expect(exists(home.project, ['a.txt', 'b.txt'])).toEqual([true, true]);
  await question.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect.poll(() => exists(home.project, ['a.txt', 'b.txt', 'c.txt'])).toEqual([false, false, true]);
});

test('S3 after a delete in several folders the next row left is current, and the next Delete asks about that row alone', async ({ home, launch }) => {
  writeTree(home.project, ['kept/z.txt', 'lib/x.ts', 'src/y.ts', 'a.txt', 'b.txt', 'c.txt']);
  const { shell, overlay } = await openFiles(launch, home);
  await filesRow(shell, 'lib').click();
  await filesRow(shell, 'src').click();
  await filesRow(shell, 'a.txt').click({ modifiers: ['ControlOrMeta'] });
  await filesRow(shell, 'lib/x.ts').click({ modifiers: ['ControlOrMeta'] });
  // the current row goes with its folder, which is selected
  await filesRow(shell, 'src/y.ts').click({ modifiers: ['ControlOrMeta'] });
  expect(await selectedRows(shell)).toEqual(['lib/x.ts', 'src', 'src/y.ts', 'a.txt']);
  await shell.keyboard.press('Delete');
  const dialog = overlay.getByRole('alertdialog');
  await dialog.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect.poll(() => exists(home.project, ['lib/x.ts', 'src', 'a.txt', 'b.txt'])).toEqual([false, false, false, true]);
  await filesRowFocused(shell, 'b.txt');
  expect(await selectedRows(shell)).toEqual([]);

  await shell.keyboard.press('Delete');
  await expect(dialog).toContainText("Are you sure you want to delete 'b.txt'?");
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await filesRowFocused(shell, 'b.txt');
  expect(exists(home.project, ['b.txt', 'c.txt', 'lib', 'kept/z.txt'])).toEqual([true, true, true, true]);
});

test('S3 the entries the trash refused get one follow-up, and Delete Permanently deletes exactly those', async ({ home, launch }) => {
  writeTree(home.project, ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']);
  const { app, shell, overlay } = await openFiles(launch, home, undefined, true);
  await failFiles(app, { trash: 'The Recycle Bin is not available', names: ['b.txt', 'c.txt'] });
  await recordToasts(app);
  await clickFile(shell, 'a.txt');
  await filesRow(shell, 'd.txt').click({ modifiers: ['Shift'] });
  await shell.keyboard.press('Delete');
  const dialog = overlay.getByRole('alertdialog');
  await dialog.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await expect(dialog).toContainText('2 of 4 items could not be moved to the trash. Do you want to delete them permanently instead?');
  await expect(dialog).toContainText('The other 2 are in the trash. This action is irreversible.');
  await expect(overlay.getByText('b.txt: The Recycle Bin is not available', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Delete Permanently', exact: true }).click();
  await expect.poll(() => exists(home.project, ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'])).toEqual([false, false, false, false, true]);
  await expect(filesRow(shell, 'd.txt')).toHaveCount(0);

  // a later delete's failure toast shows, so a toast of this one would have been sent by then
  await failFiles(app, { trash: 'The Recycle Bin is not available', remove: 'EBUSY: resource busy or locked' });
  await focusFilesRow(shell, 'e.txt');
  await shell.keyboard.press('Delete');
  await dialog.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await dialog.getByRole('button', { name: 'Delete Permanently', exact: true }).click();
  const failures = async (): Promise<string[]> => (await recordedToasts(app)).map((toast) => toast.message).filter((message) => message.includes('could not delete'));
  await expect.poll(async () => (await failures()).length).toBeGreaterThan(0);
  expect(await failures()).toEqual(['Damocles could not delete e.txt: EBUSY: resource busy or locked']);
});

test('S6 nothing deleted is an Error toast whose details say so', async ({ home, launch }) => {
  writeTree(home.project, ['a.txt', 'b.txt']);
  const { app, shell, overlay } = await openFiles(launch, home, undefined, true);
  await failFiles(app, { trash: 'permission denied' });
  await clickFile(shell, 'a.txt');
  await filesRow(shell, 'b.txt').click({ modifiers: ['Shift'] });
  await shell.keyboard.press('Delete');
  const dialog = overlay.getByRole('alertdialog');
  await dialog.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  const popup = await popupPage(app);
  const toast = popupToasts(popup).filter({ hasText: 'Damocles could not delete 2 of 2 items.' });
  await expect(toast).toContainText('Error');
  await toast.getByRole('button', { name: 'Show details', exact: true }).click();
  const details = overlay.getByRole('alertdialog', { name: /^Information Damocles could not delete 2 of 2 items\.$/ });
  await expect(details).toContainText('Nothing was deleted.');
  await overlay.getByRole('button', { name: 'OK', exact: true }).click();
  expect(exists(home.project, ['a.txt', 'b.txt'])).toEqual([true, true]);
});

test('S6 Dismiss notification closes the summary toast', async ({ home, launch }) => {
  writeTree(home.project, ['a.txt', 'b.txt']);
  const { app, shell, overlay } = await openFiles(launch, home, undefined, true);
  await failFiles(app, { trash: 'permission denied', names: ['b.txt'] });
  await clickFile(shell, 'a.txt');
  await filesRow(shell, 'b.txt').click({ modifiers: ['Shift'] });
  await shell.keyboard.press('Delete');
  const dialog = overlay.getByRole('alertdialog');
  await dialog.getByRole('button', { name: 'Move to Trash', exact: true }).click();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  const popup = await popupPage(app);
  const toast = popupToasts(popup).filter({ hasText: 'Damocles could not delete 1 of 2 items.' });
  await expect(toast).toHaveCount(1);
  await toast.getByRole('button', { name: 'Dismiss notification', exact: true }).click();
  await expect(toast).toHaveCount(0);
});

// Dragging the selection into the chat (design S4).

async function openFilesAndChat(launch: DesktopFixtures['launch'], home: HermeticHome, width: number = PORTABLE_CONTENT_SIZE.width) {
  const { app } = await launch();
  const chat = await openProjectChat(app, home.project);
  await setContentWidth(app, width);
  return { app, chat, shell: await shellPage(app) };
}

// The tree's own drag from a row: dragstart fills the DataTransfer, whose two payloads this returns ('' for one not set).
async function dragFromRow(shell: Page, treePath: string): Promise<{ rows: string; files: string }> {
  return filesRow(shell, treePath).evaluate((row, [rowMime, fileMime]) => {
    const data = new DataTransfer();
    row.dispatchEvent(new DragEvent('dragstart', { dataTransfer: data, bubbles: true, cancelable: true }));
    row.dispatchEvent(new DragEvent('dragend', { dataTransfer: data, bubbles: true }));
    return { rows: data.getData(rowMime), files: data.getData(fileMime) };
  }, [FILES_ROW_DRAG_MIME, FILE_DRAG_MIME] as const);
}

// The composer's side of that drag: over it, then dropped, with the FILE_DRAG_MIME payload the drag set.
async function dropOnComposer(chat: Page, payload: string): Promise<void> {
  const composer = chat.getByTestId('composer');
  const send = (types: readonly string[]): Promise<void> => composer.evaluate((card, [mime, value, kinds]) => {
    const data = new DataTransfer();
    data.setData(mime, value);
    for (const kind of kinds) card.dispatchEvent(new DragEvent(kind, { dataTransfer: data, bubbles: true, cancelable: true }));
  }, [FILE_DRAG_MIME, payload, types] as const);
  await send(['dragenter', 'dragover']);
  // the drag data is protected until the drop, so the composer cannot count the files on the way in
  await expect(chat.getByTestId('composer-drop-target')).toHaveText('Drop to mention in chat');
  await send(['drop']);
  await expect(chat.getByTestId('composer-drop-target')).toBeHidden();
}

const dragChip = (shell: Page) => shell.getByTestId('files-drag-image');

for (const width of [900, 1280]) {
  test(`S4 a file and folder selection dragged into the chat mentions the files only, in order, journey at ${width} px`, async ({ home, launch }) => {
    writeTree(home.project, ['src/core/index.ts', 'src/shell/components/FileIcon.vue', 'src/shell/files-tree.ts', 'src/shell/i18n.ts', 'src/shell/style.css']);
    const { app, chat, shell } = await openFilesAndChat(launch, home, width);
    await filesRow(shell, 'src').click();
    await filesRow(shell, 'src/shell').click();
    await filesRow(shell, 'src/shell/components').click();
    for (const name of ['files-tree.ts', 'i18n.ts', 'style.css']) await filesRow(shell, `src/shell/${name}`).click({ modifiers: ['ControlOrMeta'] });
    const projectKey = await selectedProjectKey(app);

    const payload = await dragFromRow(shell, 'src/shell/style.css');
    expect(JSON.parse(payload.rows)).toEqual({ projectKey, relativePaths: ['src/shell/components', 'src/shell/files-tree.ts', 'src/shell/i18n.ts', 'src/shell/style.css'] });
    expect(JSON.parse(payload.files)).toEqual({ projectKey, relativePaths: ['src/shell/files-tree.ts', 'src/shell/i18n.ts', 'src/shell/style.css'] });
    await expect(dragChip(shell)).toHaveText('@3 files · 1 folder');
    await expect(dragChip(shell).getByText('@', { exact: true })).toHaveClass(/text-\(--d-accent-text\)/);
    await dropOnComposer(chat, payload.files);
    await expect(chatInput(chat)).toHaveValue('@src/shell/files-tree.ts @src/shell/i18n.ts @src/shell/style.css ');

    const item = (name: string) => shell.getByRole('treeitem', { name, exact: true });
    await item('core').click();
    await expect(item('index.ts')).toBeVisible();
  });
}

test('S4 two files dragged into the chat are mentioned in their order, and a folders-only drag offers the chat nothing', async ({ home, launch }) => {
  writeTree(home.project, ['docs/', 'lib/', 'b.ts', 'a.ts']);
  const { app, chat, shell } = await openFilesAndChat(launch, home);
  const projectKey = await selectedProjectKey(app);
  await filesRow(shell, 'b.ts').click();
  await filesRow(shell, 'a.ts').click({ modifiers: ['ControlOrMeta'] });

  const files = await dragFromRow(shell, 'b.ts');
  expect(JSON.parse(files.files)).toEqual({ projectKey, relativePaths: ['a.ts', 'b.ts'] });
  expect(files.rows).toBe(files.files);
  await expect(dragChip(shell)).toHaveText('@2 files');
  await dropOnComposer(chat, files.files);
  await expect(chatInput(chat)).toHaveValue('@a.ts @b.ts ');

  await filesRow(shell, 'docs').click();
  await filesRow(shell, 'lib').click({ modifiers: ['ControlOrMeta'] });
  const folders = await dragFromRow(shell, 'lib');
  expect(JSON.parse(folders.rows)).toEqual({ projectKey, relativePaths: ['docs', 'lib'] });
  expect(folders.files).toBe('');
  await expect(dragChip(shell)).toHaveText('2 folders');
  await expect(dragChip(shell).getByText('@', { exact: true })).toHaveCount(0);
});
