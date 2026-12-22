import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication } from '@playwright/test';
import { openInEditor } from './support/editor';
import { activeChat, expect, test } from './support/fixtures';
import { enterVideoFullScreen, fixture, mediaEvent } from './support/media';
import { openProjectChat } from './support/screenshots';
import { openSettingsModal, settingsRow } from './support/settings';
import { onMainWindow, selectedProjectKey, shellPage, shellState } from './support/shell';
import { shownTabs, toolPane, toolTab, unsplitButton } from './support/dock';
import { DEFAULT_GRID_LAYOUT, MAX_PANE_SIZE } from '../../src/desktop/preload/shell-channels';

// Position and content size, which Electron reads exactly; getBounds reads a DIP large at 150% on Windows, but must not drift.
function placement(app: ElectronApplication) {
  return onMainWindow(app, ({ window: win }) => {
    const [x, y] = win.getPosition();
    const [width, height] = win.getContentSize();
    return { bounds: { x, y, width, height }, outer: win.getBounds(), maximized: win.isMaximized(), minimum: win.getMinimumSize() };
  });
}

// Each launch persists what the last one restored, so a restore that is not idempotent drifts a little more every launch.
test('window bounds survive restarts without drifting', async ({ launch }) => {
  const bounds = { x: 40, y: 50, width: 960, height: 640 };
  let desktop = await launch();
  await activeChat(desktop.app);
  await onMainWindow(desktop.app, ({ window: win }, b) => win.setBounds(b), bounds);
  const left = await placement(desktop.app);
  expect(left).toMatchObject({ bounds, maximized: false, minimum: [900, 600] });
  await desktop.close();

  for (const restart of [1, 2, 3, 4]) {
    desktop = await launch();
    await activeChat(desktop.app);
    expect(await placement(desktop.app), `restart ${restart}`).toEqual(left);
    await desktop.close();
  }
});

test('closing the window while a video is fullscreen keeps the placement from just before it', async ({ foreground: _foreground, home, launch }) => {
  const file = path.join(home.userData, 'window-layout.json');
  const saved = (): unknown => (fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as { window?: unknown }).window : undefined);
  fs.writeFileSync(path.join(home.project, 'clip.mp4'), fixture('landscape.mp4'));
  const desktop = await launch();
  const { app } = desktop;
  await openProjectChat(app, home.project);
  expect(await openInEditor(app, { projectKey: await selectedProjectKey(app), relativePath: 'clip.mp4' })).toMatchObject({ ok: true });
  // the video plays, so its page can go fullscreen
  await mediaEvent(app, 'playing', 'await document.querySelector("video").play();');
  await onMainWindow(app, ({ window: win }) => win.setBounds({ x: 60, y: 70, width: 1010, height: 690 }));
  const { bounds } = await placement(app);
  const windowed = { ...bounds, maximized: false, fullScreen: false };
  // Windows says moved and resized only for a drag, and Linux never does, so nothing saved this placement yet.
  if (process.platform !== 'darwin') expect(saved()).not.toEqual(windowed);

  await enterVideoFullScreen(app);
  const proc = app.process();
  await onMainWindow(app, ({ window: win }) => win.close());
  // the last window closing quits the app, except on macOS
  if (process.platform !== 'darwin') await expect.poll(() => proc.exitCode !== null || proc.signalCode !== null).toBe(true);
  await desktop.close();
  expect(saved()).toEqual(windowed);
});

// Whether the window lies wholly on the work area of the display it is on.
function onWorkArea(app: ElectronApplication) {
  return onMainWindow(app, ({ electron: { screen }, window: win }) => {
    const [x = 0, y = 0] = win.getPosition();
    const [width = 0, height = 0] = win.getContentSize();
    const area = screen.getDisplayMatching({ x, y, width, height }).workArea;
    return x >= area.x && y >= area.y && x + width <= area.x + area.width && y + height <= area.y + area.height;
  });
}

// The default content size, 1280 by 820, fit to the work area of the window's display, which on a CI runner is smaller.
function defaultSize(app: ElectronApplication) {
  return onMainWindow(app, ({ electron: { screen }, window }) => {
    const { workArea } = screen.getDisplayMatching(window.getBounds());
    return { width: Math.min(1280, workArea.width), height: Math.min(820, workArea.height) };
  });
}

test('a first launch and Restore default layout give the window exactly the default content size on the work area', async ({ launch }) => {
  const { app } = await launch();
  await activeChat(app);
  expect((await placement(app)).bounds).toMatchObject(await defaultSize(app));
  expect(await onWorkArea(app)).toBe(true);

  await onMainWindow(app, ({ window: win }) => win.setBounds({ x: 40, y: 50, width: 960, height: 640 }));
  const overlay = await openSettingsModal(app, 'appearance');
  await settingsRow(overlay, 'restore-default-layout').getByRole('button', { name: 'Restore defaults' }).click();
  const expected = await defaultSize(app);
  await expect.poll(async () => (await placement(app)).bounds).toMatchObject(expected);
  expect(await onWorkArea(app)).toBe(true);
});

// A build before the tools dock stacked the tools as sections in sectionOrder; this one adds the dock under sidebar.dock beside them.
test('a version 2 layout becomes the tools dock: its order the tab order, its first expanded tool open and the other expanded ones split', async ({ home, launch }) => {
  const file = path.join(home.userData, 'window-layout.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 2,
    sidebar: {
      sidebarVisible: true,
      sidebarWidth: 300,
      sections: {
        projects: { collapsed: false, size: 150 },
        chats: { collapsed: true },
        files: { collapsed: false, size: 150 },
        scm: { collapsed: true, size: 300 },
        graph: { collapsed: false, size: 500 },
        repos: { collapsed: true, size: 220 },
        search: { collapsed: false, size: 200 },
      },
      sectionOrder: ['search', 'chats', 'projects', 'repos', 'files', 'scm', 'graph'],
      search: {},
      scm: { viewMode: 'tree', sortKey: 'name' },
      repositories: {},
      graph: {},
      grid: DEFAULT_GRID_LAYOUT,
    },
  }));
  const { app } = await launch();
  await activeChat(app);
  const state = (await shellState(app)).layout;
  // Ports, which no version 2 file named, joins at the end; the Graph's 500 px is clamped to MAX_PANE_SIZE
  expect(state.dock).toMatchObject({ order: ['search', 'repos', 'files', 'scm', 'graph', 'ports'], open: 'search', folded: false, hidden: [], splits: [{ tool: 'files', size: 150 }, { tool: 'graph', size: MAX_PANE_SIZE }] });
  expect(state).toMatchObject({ sidebarWidth: 300, scm: { viewMode: 'tree', sortKey: 'name' } });
  // the rail and the work column never fold, so Projects and Chats leave nothing behind
  expect(state).not.toHaveProperty('sections');

  const shell = await shellPage(app);
  await expect.poll(() => shownTabs(shell)).toEqual(['search', 'repos', 'files', 'scm', 'graph']);
  await expect(toolTab(shell, 'search')).toHaveAttribute('aria-selected', 'true');
  for (const tool of ['files', 'graph'] as const) await expect(unsplitButton(shell, tool)).toBeVisible();
  for (const tool of ['repos', 'scm'] as const) await expect(toolPane(shell, tool)).toBeHidden();
  const tops = await Promise.all((['search', 'files', 'graph'] as const).map(async (tool) => (await toolPane(shell, tool).boundingBox())!.y));
  expect(tops).toEqual([...tops].sort((a, b) => a - b));

  // the next write stays version 2: the dock under sidebar.dock, beside the sections and order a build before it reads
  await unsplitButton(shell, 'graph').click();
  const written = (): { version: number; sidebar: Record<string, unknown> } => JSON.parse(fs.readFileSync(file, 'utf8')) as { version: number; sidebar: Record<string, unknown> };
  await expect.poll(() => written().sidebar['dock']).toMatchObject({ order: ['search', 'repos', 'files', 'scm', 'graph', 'ports'], open: 'search', splits: [{ tool: 'files', size: 150 }] });
  const { version, sidebar } = written();
  expect(version).toBe(2);
  expect(sidebar['sectionOrder']).toEqual(['projects', 'chats', 'search', 'repos', 'files', 'scm', 'graph']);
  expect(sidebar['sections']).toMatchObject({ projects: { collapsed: false }, chats: { collapsed: false }, search: { collapsed: false }, files: { collapsed: false, size: 150 }, graph: { collapsed: true } });
});
