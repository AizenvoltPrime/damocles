import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import type { ShellMediaViewer } from '../../src/desktop/preload/shell-channels';
import { activeChat, expect, nextChat, panelIdOf, test } from './support/fixtures';
import { activeTab, editorTab, openInEditor, quickOpen, quickPick } from './support/editor';
import { REPO_ROOT, seedStubModel, writeUserSettings } from './support/hermetic';
import { enterVideoFullScreen, fixture, inViewer, mediaEvent, padMp4, VIEWER_SCHEME, viewerPage, viewerViews, wav } from './support/media';
import { startOpenAIStub } from './support/openai-stub';
import { keyInView } from './support/pdf-view';
import { killRenderer } from './support/renderer-kill';
import { openProjectChat } from './support/screenshots';
import { holdToast, onMainWindow, popupPage, popupToasts, PRIMARY, recordToasts, selectedProjectKey, setWindowFocused, SHELL_URL, shellPage, shellState } from './support/shell';
import { addProject, sendAndAwaitEcho } from './support/ui';

// Audio and video, of a project or outside every project, open in a media tab: an isolated view plays the file from main's damocles-viewer scheme with the
// native controls, and the shell draws the card's meta line, its states and its strips. The view's DOM is reached from main.

test.describe.configure({ timeout: 240_000 });

const MIB = 1024 * 1024;
const GREEK_PLACEHOLDER = 'Ρωτήστε τον Damocles οτιδήποτε…';
const l10nEl = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'l10n', 'bundle.l10n.el.json'), 'utf8')) as Record<string, string>;

function writeMedia(project: string, files: Record<string, Buffer>): void {
  for (const [relative, bytes] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(project, relative)), { recursive: true });
    fs.writeFileSync(path.join(project, relative), bytes);
  }
}

async function openMedia(app: ElectronApplication, relativePath: string): Promise<void> {
  const projectKey = await selectedProjectKey(app);
  expect(await openInEditor(app, { projectKey, relativePath })).toMatchObject({ ok: true });
  await expect.poll(async () => (await activeTab(app))?.kind).toBe('media');
}

const viewer = async (app: ElectronApplication): Promise<ShellMediaViewer | undefined> => {
  const shown = (await activeTab(app))?.viewer;
  return shown?.kind === 'media' ? shown : undefined;
};

async function untilStatus(app: ElectronApplication, status: ShellMediaViewer['status']): Promise<void> {
  await expect.poll(async () => (await viewer(app))?.status, { timeout: 60_000 }).toBe(status);
}

/** Every status main publishes for each media tab from now on, by tab title; read it with the function returned. */
async function recordStatuses(shell: Page): Promise<() => Promise<Record<string, string[]>>> {
  await shell.evaluate(() => {
    const seen: Record<string, string[]> = {};
    (window as unknown as { mediaStatuses: Record<string, string[]> }).mediaStatuses = seen;
    window.damoclesShell!.onEditorState((state) => {
      for (const tab of state.tabs) {
        if (tab.viewer?.kind !== 'media') continue;
        const statuses = (seen[tab.title] ??= []);
        if (statuses.at(-1) !== tab.viewer.status) statuses.push(tab.viewer.status);
      }
    });
  });
  return () => shell.evaluate(() => (window as unknown as { mediaStatuses: Record<string, string[]> }).mediaStatuses);
}

const meta = (shell: Page): Locator => shell.getByTestId('media-viewer-meta');
// The card of one state; the card of the state before it may still be fading out beside it.
const statusCard = (shell: Page, status: ShellMediaViewer['status']): Locator => shell.locator(`[data-testid="media-viewer-status"][data-status="${status}"]`);

/** The URL of the page that holds keyboard focus; undefined while none does. */
const focusedUrl = (app: ElectronApplication): Promise<string | undefined> => app.evaluate(({ webContents }) => webContents.getFocusedWebContents()?.getURL());

/** Gives the shown viewer view keyboard focus, as a click in it does. */
async function focusViewer(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ webContents }, scheme) => webContents.getAllWebContents().find((contents) => !contents.isDestroyed() && contents.getURL().startsWith(scheme))!.focus(), VIEWER_SCHEME);
  await expect.poll(() => focusedUrl(app)).toMatch(new RegExp(`^${VIEWER_SCHEME}`));
}

/** The focus a viewer's page lost goes to the editor part, whose tab with no view to enter is the tab in the strip. */
async function expectFocusOnTab(app: ElectronApplication, shell: Page, name: string): Promise<void> {
  await expect.poll(() => focusedUrl(app)).toBe(SHELL_URL);
  await expect(editorTab(shell, name)).toBeFocused();
}

async function stageBounds(shell: Page): Promise<{ x: number; y: number; width: number; height: number }> {
  return shell.getByTestId('media-viewer-stage').evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.right) - Math.round(rect.left), height: Math.round(rect.bottom) - Math.round(rect.top) };
  });
}

test('a 16:9 video plays in its media tab with the native controls: play, pause, seek, speed, volume, mute, keyboard seek, picture-in-picture and fullscreen', async ({ foreground: _foreground, home, launch }) => {
  writeMedia(home.project, { 'media/landscape.mp4': fixture('landscape.mp4'), 'media/portrait.mp4': fixture('portrait.mp4') });
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openMedia(app, 'media/landscape.mp4');
  await untilStatus(app, 'ready');
  expect(await viewer(app)).toMatchObject({ media: 'video', width: 320, height: 180, durationMs: 10_000, disk: 'current' });
  await expect(meta(shell)).toHaveText(/^320 × 180 · 00:00:10 · \d+(\.\d)? kB$/);

  // The view covers exactly the tab's card, and the meta line sits under it in the shell.
  const stage = await stageBounds(shell);
  await expect.poll(async () => (await viewerViews(app)).map((view) => ({ visible: view.visible, ...view.bounds }))).toEqual([{ visible: true, ...stage }]);

  // The element the page made: native controls without download or remote playback, named for the file, letterboxed, left to right.
  const page = await viewerPage(app);
  const video = page.getByLabel('Video: landscape.mp4', { exact: true });
  await expect(video).toBeVisible();
  expect(await inViewer(app, `(() => {
    const video = document.querySelector('video');
    return { controls: video.controls, list: [...video.controlsList].sort(), fit: getComputedStyle(video).objectFit, dir: getComputedStyle(video).direction, preload: video.preload, src: new URL(video.src).pathname };
  })()`)).toEqual({ controls: true, list: ['nodownload', 'noremoteplayback'], fit: 'contain', dir: 'ltr', preload: 'metadata', src: '/file' });
  // The bridge is frozen, and a page script cannot replace it.
  expect(await inViewer(app, `(() => {
    const before = window.damoclesViewer;
    window.damoclesViewer = 1;
    return [Object.isFrozen(before), window.damoclesViewer === before, Object.keys(before).sort()];
  })()`)).toEqual([true, true, ['copyChunk', 'copyEnd', 'copyFailed', 'onCommand', 'openLink', 'report']]);

  // Play and pause, as the native Play button does with the user's click.
  await mediaEvent(app, 'playing', 'await document.querySelector("video").play();');
  await expect.poll(() => inViewer<number>(app, 'document.querySelector("video").currentTime')).toBeGreaterThan(0);
  await mediaEvent(app, 'pause', 'document.querySelector("video").pause();');
  expect(await inViewer(app, 'document.querySelector("video").paused')).toBe(true);

  // Seek, speed, volume and mute.
  await mediaEvent(app, 'seeked', 'document.querySelector("video").currentTime = 8;');
  expect(await inViewer<number>(app, 'document.querySelector("video").currentTime')).toBeCloseTo(8, 0);
  await mediaEvent(app, 'ratechange', 'document.querySelector("video").playbackRate = 2;');
  await mediaEvent(app, 'volumechange', 'document.querySelector("video").volume = 0.25;');
  await mediaEvent(app, 'volumechange', 'document.querySelector("video").muted = true;');
  expect(await inViewer(app, '(() => { const v = document.querySelector("video"); return [v.playbackRate, v.volume, v.muted]; })()')).toEqual([2, 0.25, true]);

  // The arrow keys seek the focused, paused video, as Chromium's controls take them.
  await mediaEvent(app, 'seeked', 'document.querySelector("video").currentTime = 1;');
  await inViewer(app, 'document.querySelector("video").focus()');
  await app.evaluate(({ webContents }, scheme) => {
    const view = webContents.getAllWebContents().find((contents) => !contents.isDestroyed() && contents.getURL().startsWith(scheme))!;
    view.focus();
    view.sendInputEvent({ type: 'keyDown', keyCode: 'Right' });
    view.sendInputEvent({ type: 'keyUp', keyCode: 'Right' });
  }, VIEWER_SCHEME);
  await expect.poll(() => inViewer<number>(app, 'document.querySelector("video").currentTime')).toBeGreaterThan(1);
  expect(await inViewer(app, 'document.querySelector("video").paused')).toBe(true);

  // Picture-in-picture, with the user's gesture.
  await mediaEvent(app, 'enterpictureinpicture', 'await document.querySelector("video").requestPictureInPicture();');
  expect(await inViewer(app, 'document.pictureInPictureElement === document.querySelector("video")')).toBe(true);
  await mediaEvent(app, 'leavepictureinpicture', 'await document.exitPictureInPicture();');

  // Fullscreen: main allows it for the view's own frame; the window goes fullscreen and the view covers its whole content, then
  // goes back over the card.
  const windowed = await onMainWindow(app, ({ window: win }) => win.getContentBounds());
  // the exit below waits until the window entered; the next step leaves without waiting
  await onMainWindow(app, ({ window: win }) => {
    (globalThis as unknown as { __e2eFullScreen: Promise<void> }).__e2eFullScreen = new Promise<void>((resolve) => win.once('enter-full-screen', () => resolve()));
  });
  await inViewer(app, `new Promise((resolve, reject) => {
    document.addEventListener('fullscreenchange', () => resolve(document.fullscreenElement !== null), { once: true });
    document.querySelector('video').requestFullscreen().catch(reject);
  })`, true);
  const covered = async (): Promise<boolean> => {
    const content = await onMainWindow(app, ({ window: win }) => win.getContentBounds());
    const view = (await viewerViews(app))[0]?.bounds;
    return content.width * content.height > windowed.width * windowed.height && view?.x === 0 && view.y === 0 && view.width === content.width && view.height === content.height;
  };
  await expect.poll(covered).toBe(true);
  await app.evaluate(() => (globalThis as unknown as { __e2eFullScreen: Promise<void> }).__e2eFullScreen);
  await inViewer(app, `new Promise((resolve) => {
    document.addEventListener('fullscreenchange', () => resolve(document.fullscreenElement === null), { once: true });
    document.exitFullscreen();
  })`);
  await expect.poll(async () => (await viewerViews(app)).find((view) => view.visible)?.bounds).toEqual(stage);
  // The page's exit takes the window out of the fullscreen main put it in, and the title bar follows.
  await expect.poll(() => onMainWindow(app, ({ window: win }) => win.isFullScreen())).toBe(false);
  await expect.poll(async () => (await shellState(app)).windowState).toBe('normal');

  // A page that leaves as soon as it entered, with macOS's window still on its way in, ends the same. Only the window's own enter and leave tell that end from the state before the enter.
  await onMainWindow(app, ({ window: win }) => {
    (globalThis as unknown as { __e2eLeftFullScreen: Promise<void> }).__e2eLeftFullScreen = new Promise<void>((resolve) => win.once('enter-full-screen', () => win.once('leave-full-screen', () => resolve())));
  });
  await inViewer(app, `document.querySelector('video').requestFullscreen().then(() => {
    document.exitFullscreen();
  })`, true);
  await app.evaluate(() => (globalThis as unknown as { __e2eLeftFullScreen: Promise<void> }).__e2eLeftFullScreen);
  await expect.poll(() => inViewer(app, 'document.fullscreenElement === null')).toBe(true);
  await expect.poll(async () => (await viewerViews(app)).find((view) => view.visible)?.bounds).toEqual(stage);
  await expect.poll(() => onMainWindow(app, ({ window: win }) => win.isFullScreen())).toBe(false);
  await expect.poll(async () => (await shellState(app)).windowState).toBe('normal');

  // Leaving the window's fullscreen without the page, as the green button and the Window menu do, ends the page's fullscreen too.
  await onMainWindow(app, ({ window: win }) => {
    (globalThis as unknown as { __e2eFullScreen: Promise<void> }).__e2eFullScreen = new Promise<void>((resolve) => win.once('enter-full-screen', () => resolve()));
  });
  await inViewer(app, `new Promise((resolve, reject) => {
    document.addEventListener('fullscreenchange', () => resolve(document.fullscreenElement !== null), { once: true });
    document.querySelector('video').requestFullscreen().catch(reject);
  })`, true);
  await expect.poll(covered).toBe(true);
  await app.evaluate(() => (globalThis as unknown as { __e2eFullScreen: Promise<void> }).__e2eFullScreen);
  await inViewer(app, `void (window.__e2eLeft = new Promise((resolve) => {
    document.addEventListener('fullscreenchange', () => resolve(document.fullscreenElement === null), { once: true });
  }))`);
  await onMainWindow(app, ({ window: win }) => win.setFullScreen(false));
  expect(await inViewer<boolean>(app, 'window.__e2eLeft')).toBe(true);
  await expect.poll(async () => (await viewerViews(app)).find((view) => view.visible)?.bounds).toEqual(stage);
  await expect.poll(async () => (await shellState(app)).windowState).toBe('normal');

  // A 9:16 video in its own tab: letterboxed at the sides, with its own meta line.
  await openMedia(app, 'media/portrait.mp4');
  await untilStatus(app, 'ready');
  expect(await viewer(app)).toMatchObject({ media: 'video', width: 180, height: 320, durationMs: 10_000 });
  await expect(meta(shell)).toHaveText(/^180 × 320 · 00:00:10 · /);
  await expect((await viewerPage(app)).getByLabel('Video: portrait.mp4', { exact: true })).toBeVisible();
});

test('large files open as media with no Open Anyway, and seek past what is buffered: a padded 70 MiB MP4 and a long WAV', async ({ home, launch }) => {
  // the WAV is 52.8 MB; Chromium takes its length from the first response, so a response cut short would shorten it
  const WAV_SECONDS = 6600;
  writeMedia(home.project, { 'media/big.mp4': padMp4(fixture('landscape.mp4'), 70 * MIB), 'media/long.wav': wav(WAV_SECONDS) });
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  const statuses = await recordStatuses(shell);

  await openMedia(app, 'media/big.mp4');
  await untilStatus(app, 'ready');
  expect(await viewer(app)).toMatchObject({ media: 'video', width: 320, height: 180, durationMs: 10_000, sizeBytes: 70 * MIB });
  await expect(meta(shell)).toHaveText('320 × 180 · 00:00:10 · 70 MB');
  await expect(shell.getByTestId('editor-open-anyway')).toHaveCount(0);
  await expect(shell.getByTestId('editor-not-displayed')).toHaveCount(0);
  // its samples sit past 70 MiB of padding, so a frame near the end decodes only from a range read there
  await mediaEvent(app, 'seeked', 'document.querySelector("video").currentTime = 9.5;');
  await expect.poll(() => inViewer<number>(app, 'document.querySelector("video").readyState')).toBeGreaterThanOrEqual(2);

  await openMedia(app, 'media/long.wav');
  await untilStatus(app, 'ready');
  expect(await viewer(app)).toMatchObject({ media: 'audio', durationMs: WAV_SECONDS * 1000 });
  await expect(meta(shell)).toHaveText(/^01:50:00 · 50(\.\d)? MB$/);
  const target = WAV_SECONDS - 1;
  expect(await inViewer<number>(app, '(() => { const b = document.querySelector("audio").buffered; return b.length === 0 ? 0 : b.end(b.length - 1); })()')).toBeLessThan(target);
  await mediaEvent(app, 'seeked', `document.querySelector("audio").currentTime = ${target};`, 'audio');
  expect(await inViewer<number>(app, 'document.querySelector("audio").currentTime')).toBeCloseTo(target, 0);
  await mediaEvent(app, 'playing', 'await document.querySelector("audio").play();', 'audio');
  // main answers a read past MAX_FILE_READS_IN_FLIGHT with 429, which a view shows as a read error; no load or seek reached it
  const seen = await statuses();
  expect(Object.keys(seen).sort()).toEqual(['big.mp4', 'long.wav']);
  for (const [name, each] of Object.entries(seen)) {
    expect(each, name).not.toContain('readError');
    expect(each.at(-1), name).toBe('ready');
  }
});

test('a video changed or deleted on disk before its view loads says it could not be opened, never that its format can\'t be played', async ({ home, launch }) => {
  const others = ['b', 'c', 'd', 'e'].map((name) => `media/${name}.mp4`);
  writeMedia(home.project, {
    'media/clip.mp4': fixture('landscape.mp4'),
    'media/gone.mp4': fixture('landscape.mp4'),
    ...Object.fromEntries(others.map((file) => [file, fixture('portrait.mp4')])),
  });
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  // four other views going live let the first two views go, so each of their tabs builds a new view when it shows again
  for (const file of ['media/clip.mp4', 'media/gone.mp4', ...others]) {
    await openMedia(app, file);
    await untilStatus(app, 'ready');
  }
  await expect.poll(async () => (await viewerViews(app)).length).toBe(4);
  const statuses = await recordStatuses(shell);

  fs.writeFileSync(path.join(home.project, 'media', 'clip.mp4'), fixture('portrait.mp4'));
  fs.rmSync(path.join(home.project, 'media', 'gone.mp4'));
  await expect(editorTab(shell, 'clip.mp4')).toContainText('Changed on disk');
  await expect(editorTab(shell, 'gone.mp4')).toHaveAttribute('data-deleted', 'true');

  for (const name of ['clip.mp4', 'gone.mp4']) {
    await editorTab(shell, name).click();
    await untilStatus(app, 'readError');
    await expect(statusCard(shell, 'readError')).toContainText(`Damocles could not open '${name}'.`);
    await expect(statusCard(shell, 'unsupported')).toHaveCount(0);
  }
  expect(Object.values(await statuses()).flat()).not.toContain('unsupported');
});

test('a video outside every project opens from its typed path in a media tab, read in ranges with no Open Anyway, and seeks past what is buffered', async ({ foreground: _foreground, home, launch }) => {
  const file = path.join(home.root, 'outside', 'clips', 'outside-clip.mp4');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, padMp4(fixture('landscape.mp4'), 20 * MIB));
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);

  const overlay = await quickOpen(app, file);
  await expect(quickPick(overlay).getByTestId('quick-pick-item').first()).toContainText('outside-clip.mp4');
  await overlay.getByTestId('quick-pick-input').press('Enter');
  await expect.poll(async () => (await activeTab(app))?.kind).toBe('media');
  expect(await activeTab(app)).toMatchObject({ title: 'outside-clip.mp4', displayPath: file });
  expect((await activeTab(app))?.projectKey).toBeUndefined();
  await untilStatus(app, 'ready');
  expect(await viewer(app)).toMatchObject({ media: 'video', width: 320, height: 180, durationMs: 10_000, sizeBytes: 20 * MIB, disk: 'current' });
  await expect(meta(shell)).toHaveText(/^320 × 180 · 00:00:10 · /);
  await expect(shell.getByTestId('editor-open-anyway')).toHaveCount(0);
  await expect(shell.getByTestId('editor-not-displayed')).toHaveCount(0);
  await expect((await viewerPage(app)).getByLabel('Video: outside-clip.mp4', { exact: true })).toBeVisible();

  // its samples sit past 20 MiB of padding, so a frame near the end decodes only from a range read there
  await mediaEvent(app, 'seeked', 'document.querySelector("video").currentTime = 9.5;');
  await expect.poll(() => inViewer<number>(app, 'document.querySelector("video").readyState')).toBeGreaterThanOrEqual(2);
  await mediaEvent(app, 'playing', 'await document.querySelector("video").play();');
  expect((await viewer(app))?.status).toBe('ready');
});

test('an audio-only WebM opens as the audio card, named for the file', async ({ home, launch }) => {
  writeMedia(home.project, { 'clips/audio-only.webm': fixture('audio-only.webm') });
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openMedia(app, 'clips/audio-only.webm');
  await untilStatus(app, 'ready');
  expect(await viewer(app)).toMatchObject({ media: 'audio' });
  expect((await viewer(app))?.durationMs).toBeGreaterThanOrEqual(3000);
  await expect(meta(shell)).toHaveText(/^00:00:03 · \d+(\.\d)? kB$/);
  const page = await viewerPage(app);
  await expect(page.getByLabel('Audio: audio-only.webm', { exact: true })).toBeVisible();
  await expect(page.getByText('audio-only.webm', { exact: true })).toBeVisible();
  expect(await inViewer(app, '[document.querySelectorAll("video").length, document.querySelector("audio").controls, [...document.querySelector("audio").controlsList].sort()]')).toEqual([0, true, ['nodownload', 'noremoteplayback']]);
  await mediaEvent(app, 'playing', 'await document.querySelector("audio").play();', 'audio');
});

test('a file Chromium cannot decode says its format can\'t be played here and offers only Reveal in File Explorer', async ({ home, launch }) => {
  writeMedia(home.project, { 'media/broken.mp4': Buffer.from('this is no video at all\n'.repeat(400)) });
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openMedia(app, 'media/broken.mp4');
  await untilStatus(app, 'unsupported');
  const status = statusCard(shell, 'unsupported');
  await expect(status).toContainText('This file\'s format can\'t be played here');
  await expect(status).toContainText('Open it from File Explorer in an app that plays it. 9.4 kB');
  await expect(status.getByRole('button')).toHaveText(['Reveal in File Explorer']);
  await expect(shell.getByTestId('editor-open-anyway')).toHaveCount(0);
  await expect(meta(shell)).toHaveCount(0);
  await expect.poll(async () => (await viewerViews(app)).filter((view) => view.visible)).toEqual([]);
});

test('a crashed view says the file could not be opened, hands on the keyboard focus it held, and Retry plays it again', async ({ foreground: _foreground, home, launch }) => {
  writeMedia(home.project, { 'media/landscape.mp4': fixture('landscape.mp4') });
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openMedia(app, 'media/landscape.mp4');
  await untilStatus(app, 'ready');
  await focusViewer(app);

  await killRenderer(app, VIEWER_SCHEME);
  await untilStatus(app, 'readError');
  await expectFocusOnTab(app, shell, 'landscape.mp4');
  await expect(statusCard(shell, 'readError')).toContainText('Damocles could not open \'landscape.mp4\'.');
  await expect.poll(async () => (await viewerViews(app)).filter((view) => view.visible)).toEqual([]);
  await shell.getByTestId('media-viewer-retry').click();
  await untilStatus(app, 'ready');
  await expect((await viewerPage(app)).getByLabel('Video: landscape.mp4', { exact: true })).toBeVisible();
});

test('a page that closes itself leaves the error card, no view in the window, and the keyboard focus it held on its tab', async ({ foreground: _foreground, home, launch }) => {
  writeMedia(home.project, { 'media/landscape.mp4': fixture('landscape.mp4') });
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openMedia(app, 'media/landscape.mp4');
  await untilStatus(app, 'ready');
  await focusViewer(app);

  // from a task of its own, so the script's result reaches main before its page goes
  await inViewer(app, 'void setTimeout(() => window.close(), 0)');
  await untilStatus(app, 'readError');
  await expect(statusCard(shell, 'readError')).toContainText('Damocles could not open \'landscape.mp4\'.');
  expect(await viewerViews(app)).toEqual([]);
  await expectFocusOnTab(app, shell, 'landscape.mp4');
});

test('a fullscreen video leaves fullscreen, and the window with it, when another tab, a chat or another part takes over, and the keyboard focus goes there', async ({ foreground: _foreground, home, launch }) => {
  writeMedia(home.project, { 'media/landscape.mp4': fixture('landscape.mp4'), 'notes.txt': Buffer.from('notes\n') });
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const { app } = await launch();
    const first = await openProjectChat(app, home.project);
    const shell = await shellPage(app);

    // The first chat finishes while the window is away, so its popup waits to be clicked.
    await recordToasts(app);
    await setWindowFocused(app, false);
    await sendAndAwaitEcho(first, 'work while I watch');
    const finished = popupToasts(await popupPage(app)).filter({ hasText: 'Finished' });
    await holdToast(app, finished);
    await setWindowFocused(app, undefined);

    await openMedia(app, 'media/landscape.mp4');
    await untilStatus(app, 'ready');
    const stage = await stageBounds(shell);
    const fullscreen = (): Promise<boolean> => onMainWindow(app, ({ window: win }) => win.isFullScreen());
    // the page, its view and the window are all back as they were before the fullscreen
    const expectWindowed = async (): Promise<void> => {
      await expect.poll(fullscreen).toBe(false);
      await expect.poll(async () => (await shellState(app)).windowState).toBe('normal');
      await expect.poll(async () => (await viewerViews(app)).find((view) => view.visible)?.bounds).toEqual(stage);
      await expect.poll(() => inViewer(app, 'document.fullscreenElement === null')).toBe(true);
    };
    const chatFocused = async (chat: Page): Promise<void> => {
      await expect.poll(() => focusedUrl(app)).toBe(chat.url());
    };

    await focusViewer(app);
    await enterVideoFullScreen(app);
    // Another window taking the keyboard and giving it back ends no fullscreen, though the shell's page, a sidebar row focused in
    // it, holds focus for a moment as the window activates; macOS gives that page none.
    if (process.platform !== 'darwin') {
      await shell.getByTestId('sidebar').getByRole('button').first().focus();
      await onMainWindow(app, async ({ electron: { BrowserWindow }, window: main }) => {
        const next = (win: Electron.BrowserWindow, event: 'blur' | 'focus' | 'closed'): Promise<void> => new Promise((resolve) => win.once(event as 'blur', () => resolve()));
        const left = next(main, 'blur');
        const other = new BrowserWindow({ width: 320, height: 240 });
        other.focus();
        await left;
        const back = next(main, 'focus');
        main.focus();
        await back;
        const closed = next(other, 'closed');
        other.close();
        await closed;
      });
      await expect.poll(() => focusedUrl(app)).toMatch(new RegExp(`^${VIEWER_SCHEME}`));
      // answered after every part the shell reported meanwhile
      await shellState(app);
      expect(await inViewer(app, 'document.fullscreenElement !== null')).toBe(true);
      expect(await fullscreen()).toBe(true);
    }

    // F6 to the chat, Shift+F6 to the sidebar, and Find in Files, whose query sits in the sidebar.
    await keyInView(app, 'F6');
    await chatFocused(first);
    await expectWindowed();
    await enterVideoFullScreen(app);
    await keyInView(app, 'F6', ['shift']);
    await expectWindowed();
    await expect.poll(() => focusedUrl(app)).toBe(SHELL_URL);
    await enterVideoFullScreen(app);
    await keyInView(app, 'F', [PRIMARY, 'shift']);
    await expectWindowed();
    await expect.poll(() => focusedUrl(app)).toBe(SHELL_URL);
    await expect(shell.getByTestId('search-query')).toBeFocused();

    // Ctrl+N shows a new chat and focuses it.
    await enterVideoFullScreen(app);
    await keyInView(app, 'N', [PRIMARY]);
    const second = await nextChat(app, [first]);
    await chatFocused(second);
    await expectWindowed();

    // The first chat's popup shows that chat and focuses it.
    await enterVideoFullScreen(app);
    await finished.getByRole('button', { name: 'Open chat' }).click();
    await chatFocused(first);
    await expectWindowed();
    expect(panelIdOf(await activeChat(app))).toBe(panelIdOf(first));

    // Another tab hides the video's view, whose page leaves its fullscreen all the same.
    await enterVideoFullScreen(app);
    const projectKey = await selectedProjectKey(app);
    expect(await openInEditor(app, { projectKey, relativePath: 'notes.txt' })).toMatchObject({ ok: true });
    await expect.poll(fullscreen).toBe(false);
    await expect.poll(async () => (await viewerViews(app)).map((view) => view.visible)).toEqual([false]);
    await expect.poll(async () => (await shellState(app)).windowState).toBe('normal');
    await editorTab(shell, 'landscape.mp4').click();
    await expectWindowed();
  } finally {
    await stub.close();
  }
});

test('a fullscreen video whose stream turns bad takes the window out of fullscreen, its card saying so', async ({ foreground: _foreground, home, launch }) => {
  writeMedia(home.project, { 'media/landscape.mp4': fixture('landscape.mp4') });
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openMedia(app, 'media/landscape.mp4');
  await untilStatus(app, 'ready');
  await enterVideoFullScreen(app);

  // the media element reports the failure as a stream that turned bad does
  await inViewer(app, `(() => {
    const video = document.querySelector('video');
    Object.defineProperty(video, 'error', { value: { code: 3 } });
    video.dispatchEvent(new Event('error'));
  })()`);
  await untilStatus(app, 'unsupported');
  await expect.poll(() => onMainWindow(app, ({ window: win }) => win.isFullScreen())).toBe(false);
  await expect.poll(async () => (await shellState(app)).windowState).toBe('normal');
  await expect(statusCard(shell, 'unsupported')).toBeVisible();
  await expect.poll(async () => (await viewerViews(app)).map((view) => view.visible)).toEqual([false]);
});

test('a video changed on disk pauses under its strip until Reload plays the new version; a deleted one stops', async ({ home, launch }) => {
  writeMedia(home.project, { 'media/clip.mp4': fixture('landscape.mp4') });
  const { app } = await launch();
  await openProjectChat(app, home.project);
  const shell = await shellPage(app);
  await openMedia(app, 'media/clip.mp4');
  await untilStatus(app, 'ready');
  await mediaEvent(app, 'playing', 'await document.querySelector("video").play();');

  fs.writeFileSync(path.join(home.project, 'media', 'clip.mp4'), fixture('portrait.mp4'));
  const changed = shell.getByTestId('media-viewer-changed');
  await expect(changed).toContainText('clip.mp4 changed on disk. Reload to play the new version.');
  await expect(changed.getByRole('button')).toHaveText(['Reload']);
  await expect(editorTab(shell, 'clip.mp4')).toContainText('Changed on disk');
  await expect.poll(() => inViewer(app, 'document.querySelector("video").paused')).toBe(true);
  await shell.getByTestId('media-viewer-reload').click();
  await expect(changed).toHaveCount(0);
  await untilStatus(app, 'ready');
  expect(await viewer(app)).toMatchObject({ disk: 'current', width: 180, height: 320 });
  await expect(meta(shell)).toHaveText(/^180 × 320 · 00:00:10 · /);
  await expect(editorTab(shell, 'clip.mp4')).not.toContainText('Changed on disk');

  fs.rmSync(path.join(home.project, 'media', 'clip.mp4'));
  await expect(shell.getByTestId('media-viewer-deleted')).toHaveText('This file was deleted on disk. Playback stopped.');
  await expect(editorTab(shell, 'clip.mp4')).toHaveAttribute('data-deleted', 'true');
});

test('in Greek the tab speaks Greek, the view\'s page takes the language, and the player stays left to right', async ({ home, launch }) => {
  writeUserSettings(home, { 'damocles.desktop.language': 'el' });
  writeMedia(home.project, { 'media/landscape.mp4': fixture('landscape.mp4'), 'media/broken.mp4': Buffer.from('no video\n'.repeat(100)) });
  const { app } = await launch();
  await expect((await activeChat(app)).getByPlaceholder(GREEK_PLACEHOLDER)).toBeVisible();
  await addProject(app, home.project, true, {
    prompt: l10nEl['Do you trust the authors of the files in {0}?']!.split('{0}')[0]!.trimEnd(),
    trust: l10nEl['Trust Folder']!,
    dontTrust: l10nEl["Don't Trust"]!,
  });
  const shell = await shellPage(app);
  await openMedia(app, 'media/landscape.mp4');
  await untilStatus(app, 'ready');
  await expect(meta(shell)).toHaveText(/^320 × 180 · 00:00:10 · \d+(,\d)? kB$/);
  await expect((await viewerPage(app)).getByLabel('Βίντεο: landscape.mp4', { exact: true })).toBeVisible();
  expect(await inViewer(app, '[document.documentElement.lang, getComputedStyle(document.querySelector("video")).direction, document.querySelector(".player").dir]')).toEqual(['el', 'ltr', 'ltr']);

  await openMedia(app, 'media/broken.mp4');
  await untilStatus(app, 'unsupported');
  await expect(statusCard(shell, 'unsupported')).toContainText('Η μορφή αυτού του αρχείου δεν αναπαράγεται εδώ');
  await expect(statusCard(shell, 'unsupported').getByRole('button')).toHaveText(['Εμφάνιση στην Εξερεύνηση αρχείων']);
});

test('a media tab comes back after a relaunch and plays from its start', async ({ home, launch }) => {
  writeMedia(home.project, { 'media/landscape.mp4': fixture('landscape.mp4') });
  {
    const { app, close } = await launch();
    await openProjectChat(app, home.project);
    await openMedia(app, 'media/landscape.mp4');
    await untilStatus(app, 'ready');
    await mediaEvent(app, 'seeked', 'document.querySelector("video").currentTime = 6;');
    await close();
  }
  const { app } = await launch();
  const shell = await shellPage(app);
  await expect(editorTab(shell, 'landscape.mp4')).toHaveAttribute('data-kind', 'media');
  await editorTab(shell, 'landscape.mp4').click();
  await untilStatus(app, 'ready');
  await expect(meta(shell)).toHaveText(/^320 × 180 · 00:00:10 · /);
  expect(await inViewer(app, 'document.querySelector("video").currentTime')).toBe(0);
});
