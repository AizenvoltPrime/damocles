import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { OVERLAY_ACK_TIMEOUT_MS, OVERLAY_CHANNELS, type HostCardInfo, type RemovalInfo } from '../../src/desktop/preload/overlay-channels';
import { logBeforeQuit } from './support/app';
import { activeChat, expect, nextChat, test } from './support/fixtures';
import { seedStubModel } from './support/hermetic';
import { startOpenAIStub } from './support/openai-stub';
import { overlayViewState, readyOverlay } from './support/overlay';
import { answerOverlayCall, holdMainPushes, toOverlay } from './support/overlay-standins';
import { killRenderer } from './support/renderer-kill';
import { settingsRow, openSettingsModal, setContentSize, settingsModal } from './support/settings';
import { OVERLAY_URL, shellState } from './support/shell';
import { projectKeyOf, readyShell } from './support/shell-ui';
import { addProject, answerMessageBoxes, answerOpenDialog, askedDialogs, chatInput, clickMenu, messageBoxes, sendAndAwaitEcho, setLook, TRUST_PROMPT } from './support/ui';

const SWITCH_PROMPT = 'Switch this panel to beta?';

// Every question must render in the overlay; a native box while the overlay is healthy is a failure, so main records any.
async function forbidNativeBoxes(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ dialog }) => {
    const g = globalThis as unknown as { __e2eNativeBoxes?: string[] };
    g.__e2eNativeBoxes = [];
    dialog.showMessageBox = ((...args: unknown[]) => {
      const options = (args.length > 1 ? args[1] : args[0]) as { message: string };
      g.__e2eNativeBoxes!.push(options.message);
      return Promise.reject(new Error('dialog.showMessageBox called while the overlay is healthy'));
    }) as typeof dialog.showMessageBox;
  });
}

async function nativeBoxes(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(() => (globalThis as unknown as { __e2eNativeBoxes?: string[] }).__e2eNativeBoxes ?? []);
}

async function addProjectFromMenu(app: ElectronApplication, dir: string): Promise<void> {
  await answerOpenDialog(app, dir);
  await clickMenu(app, 'damocles.addProject');
}

const dialogIn = (overlay: Page) => overlay.getByRole('alertdialog');

// Whether the overlay still lies over the whole window, as it does while a popup is open.
async function overlayCoversWindow(app: ElectronApplication): Promise<boolean> {
  const view = await overlayViewState(app);
  return view.visible && view.bounds.width === view.content.width && view.bounds.height === view.content.height;
}

test('every question renders as the overlay dialog: the trust question and a folder switch over the settings modal, in Dark and Light, never the OS box', async ({ home, launch }) => {
  test.setTimeout(180_000);
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const beta = path.join(path.dirname(home.project), 'beta');
    fs.mkdirSync(beta, { recursive: true });
    const { app } = await launch();
    const first = await activeChat(app);
    await expect(chatInput(first)).toBeVisible();
    await forbidNativeBoxes(app);
    const overlay = await readyOverlay(app);

    // The trust question: Don't Trust is Cancel and focused first, so neither Enter nor Escape grants trust.
    await addProjectFromMenu(app, home.project);
    const trust = dialogIn(overlay);
    await expect(trust).toBeVisible();
    await expect(trust).toHaveAttribute('aria-modal', 'true');
    await expect(trust.getByRole('heading')).toHaveText(`${TRUST_PROMPT} ${home.project}?`);
    await expect(trust).toContainText('Trusting this folder does not trust its subfolders.');
    await expect(trust.getByRole('button', { name: 'Don\'t Trust' })).toBeFocused();
    await overlay.keyboard.press('Escape');
    await expect(trust).toHaveCount(0);
    await expect.poll(async () => (await shellState(app)).projects.find((p) => p.fsPath === home.project)?.trusted).toBe(false);
    // The overlay answers once the exit has played; main then takes it off the window, and only then can the sidebar be clicked.
    await expect.poll(() => overlayCoversWindow(app)).toBe(false);

    // Asked again from the project header's Untrusted badge; Trust Folder grants it.
    const shell = await readyShell(app);
    const alphaKey = await projectKeyOf(app, 'alpha');
    await expect(shell.getByTestId('project-header')).toHaveAttribute('data-project-key', alphaKey);
    await shell.getByTestId('project-header').getByTestId('untrusted-badge').click();
    await expect(trust).toBeVisible();
    await trust.getByRole('button', { name: 'Trust Folder' }).click();
    await expect.poll(async () => (await shellState(app)).projects.find((p) => p.key === alphaKey)?.trusted).toBe(true);

    // A folder switch, asked from the settings modal, stacks above it.
    const alphaChat = await activeChat(app);
    await sendAndAwaitEcho(alphaChat, 'work in alpha');
    const betaOpened = nextChat(app, app.windows());
    await addProjectFromMenu(app, beta);
    await trust.getByRole('button', { name: 'Trust Folder' }).click();
    await expect(chatInput(await betaOpened)).toBeVisible();
    await shell.evaluate(async (key) => window.damoclesShell!.selectProject(key), alphaKey);
    await expect.poll(async () => (await shellState(app)).selected.projectKey).toBe(alphaKey);
    const alphaChatId = (await shellState(app)).selected.chatId;

    for (const theme of ['dark', 'light'] as const) {
      await expect.poll(() => overlayCoversWindow(app)).toBe(false);
      await setLook(app, theme);
      await expect(overlay.locator('body')).toHaveClass(new RegExp(`vscode-${theme}`));
      const modal = await openSettingsModal(app, 'chat');
      const folder = settingsRow(modal, 'workspace-folder').getByRole('combobox');
      await folder.click();
      await modal.getByRole('option', { name: /^beta/ }).click();
      const question = dialogIn(modal);
      await expect(question).toBeVisible();
      await expect(question.getByRole('heading')).toContainText(SWITCH_PROMPT);
      await expect(settingsModal(modal)).toBeVisible();
      // The dialog paints above the modal: the point at its centre belongs to the dialog.
      expect(await question.evaluate((element) => {
        const box = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      })).toBe(true);
      await expect(question.getByRole('button', { name: 'Start new conversation' })).toBeFocused();
      if (theme === 'dark') {
        // Cancel keeps the chat where it was, and focus returns to the row's control.
        await modal.keyboard.press('Escape');
        await expect(question).toHaveCount(0);
        await expect(settingsModal(modal)).toBeVisible();
        await expect(folder).toBeFocused();
        expect((await shellState(app)).selected.projectKey).toBe(alphaKey);
        await modal.keyboard.press('Escape');
        await expect(settingsModal(modal)).toHaveCount(0);
      } else {
        // Enter activates the focused action: the chat starts over in beta.
        await modal.keyboard.press('Enter');
        await expect(question).toHaveCount(0);
        await expect.poll(async () => (await shellState(app)).selected.projectKey).not.toBe(alphaKey);
        await modal.keyboard.press('Escape');
      }
    }
    expect((await shellState(app)).selected.chatId).not.toBe(alphaChatId);
    expect(await nativeBoxes(app)).toEqual([]);
  } finally {
    await stub.close();
  }
});

// reka holds the body's pointer-events at none while a select's list is open and through its exit animation.
test('a question asked while a select\'s list is open takes the pointer from its first frame', async ({ home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const { app } = await launch({ env: { DAMOCLES_E2E_HOOKS: '1' } });
    await expect(chatInput(await activeChat(app))).toBeVisible();
    await forbidNativeBoxes(app);
    const modal = await openSettingsModal(app, 'defaults');
    await settingsRow(modal, 'damocles.model').getByRole('combobox').click();
    await expect(modal.getByRole('listbox')).toBeVisible();
    // Read in the task that inserts the dialog, before the list can react to the focus the dialog takes.
    await modal.evaluate(() => {
      const g = window as unknown as { __e2eFirstHit?: { bodyPointerEvents: string; hit: boolean } };
      new MutationObserver((_records, observer) => {
        const dialog = document.querySelector('[role="alertdialog"]');
        if (!dialog) return;
        observer.disconnect();
        const box = dialog.getBoundingClientRect();
        const hit = dialog.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        g.__e2eFirstHit = { bodyPointerEvents: document.body.style.pointerEvents, hit };
      }).observe(document.body, { childList: true, subtree: true });
    });

    await app.evaluate(() => {
      type Text = { message: string };
      const g = globalThis as unknown as { __damoclesE2e: { notifications: { warn(message: Text, actions: Text[], options: { modal: boolean }): Promise<number | undefined> } }; __e2eAnswer?: Promise<number | undefined> };
      g.__e2eAnswer = g.__damoclesE2e.notifications.warn({ message: 'Proceed over the open list?' }, [{ message: 'Proceed' }], { modal: true });
    });
    const question = dialogIn(modal);
    await expect(question).toBeVisible();
    expect(await modal.evaluate(() => (window as unknown as { __e2eFirstHit?: unknown }).__e2eFirstHit)).toEqual({ bodyPointerEvents: 'none', hit: true });
    await question.getByRole('button', { name: 'Proceed' }).click();
    // the host answers with the chosen action's index
    expect(await app.evaluate(() => (globalThis as unknown as { __e2eAnswer: Promise<number | undefined> }).__e2eAnswer)).toBe(0);
    expect(await nativeBoxes(app)).toEqual([]);
  } finally {
    await stub.close();
  }
});

// The question's scrim covers the shell, so the card is asked for through a route it does not cover, as the native menu
// or a toast's Details in the popup window would. A click on that scrim answers the question Cancel by design, so the card
// must not lie under it, where it would draw the user's click.
test('a host card asked for while a question is open waits unsent for its answer, with nothing of it under the scrim, then opens and works', async ({ launch }) => {
  const { app } = await launch({ env: { DAMOCLES_E2E_HOOKS: '1' } });
  await expect(chatInput(await activeChat(app))).toBeVisible();
  await forbidNativeBoxes(app);
  const overlay = await readyOverlay(app);
  const hostId = await app.evaluate(() => (globalThis as unknown as { __damoclesE2e: { remote: { addHost(target: { alias: string; name: string }): Promise<string> } } }).__damoclesE2e.remote.addHost({ alias: 'prod-1', name: 'prod-1' }));
  // main's requests to the overlay page, by kind, in the order it sent them
  await app.evaluate(({ webContents }, { url, channel }) => {
    const page = webContents.getAllWebContents().find((contents) => contents.getURL() === url)!;
    const g = globalThis as unknown as { __e2eOverlayKinds: string[] };
    g.__e2eOverlayKinds = [];
    const send = page.send.bind(page);
    page.send = (sent: string, ...args: unknown[]): void => {
      if (sent === channel) g.__e2eOverlayKinds.push((args[0] as { request: { kind: string } }).request.kind);
      send(sent, ...args);
    };
  }, { url: OVERLAY_URL, channel: OVERLAY_CHANNELS.request });
  const sentKinds = (): Promise<string[]> => app.evaluate(() => (globalThis as unknown as { __e2eOverlayKinds: string[] }).__e2eOverlayKinds);

  await app.evaluate(() => {
    type Text = { message: string };
    const g = globalThis as unknown as { __damoclesE2e: { notifications: { warn(message: Text, actions: Text[], options: { modal: boolean }): Promise<number | undefined> } }; __e2eAnswer?: Promise<number | undefined> };
    g.__e2eAnswer = g.__damoclesE2e.notifications.warn({ message: 'Proceed before the host card?' }, [{ message: 'Proceed' }], { modal: true });
  });
  const question = dialogIn(overlay);
  await expect(question).toBeVisible();
  const shell = await readyShell(app);
  const cardClosed = shell.evaluate((id) => window.damoclesShell!.showHostCard(id, { x: 40, y: 8, width: 90, height: 28 }), hostId);
  await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __damoclesE2e: { overlayWaiting(kind: string): boolean } }).__damoclesE2e.overlayWaiting('connect'))).toBe(true);
  expect(await sentKinds()).toEqual(['message']);
  await expect(overlay.getByTestId('connect-dialog')).toHaveCount(0);
  // the point the card would hang over, below its chip, belongs to the question's scrim alone
  expect(await overlay.evaluate(() => document.elementFromPoint(80, 80)?.classList.contains('overlay-dialog'))).toBe(true);
  await expect(question).toBeVisible();

  await question.getByRole('button', { name: 'Proceed' }).click();
  const card = overlay.getByTestId('host-card');
  await expect(card).toBeVisible();
  await expect(card.getByTestId('host-card-name')).toHaveText('prod-1');
  await expect(question).toHaveCount(0);
  expect(await sentKinds()).toEqual(['message', 'connect']);
  await card.getByTestId('host-card-name').click();
  await expect(card).toBeVisible();
  await overlay.keyboard.press('Escape');
  await expect(overlay.getByTestId('connect-dialog')).toHaveCount(0);
  await cardClosed;
  expect(await app.evaluate(() => (globalThis as unknown as { __e2eAnswer: Promise<number | undefined> }).__e2eAnswer)).toBe(0);
  expect(await nativeBoxes(app)).toEqual([]);
});

test('with the overlay crashed, the question falls back to the OS message box and its answer still reaches the caller', async ({ home, launch }) => {
  const desktop = await launch();
  const { app } = desktop;
  await expect(chatInput(await activeChat(app))).toBeVisible();
  const overlay = await readyOverlay(app);
  await answerMessageBoxes(app, { [TRUST_PROMPT]: 'Trust Folder' });

  await addProjectFromMenu(app, home.project);
  await expect(dialogIn(overlay)).toBeVisible();
  await killRenderer(app, OVERLAY_URL);

  await expect.poll(async () => (await messageBoxes(app)).filter((box) => box.message.startsWith(TRUST_PROMPT))).toEqual([
    expect.objectContaining({ parented: true, buttons: ['Trust Folder', 'Don\'t Trust'] }),
  ]);
  await expect.poll(async () => (await shellState(app)).projects.find((p) => p.fsPath === home.project)?.trusted).toBe(true);
  await expect.poll(() => desktop.output()).toMatch(/\[dialog\] the overlay could not ask \(The overlay page stopped\); asking with the OS message box/);
  // Main reloads the crashed page; the test ends only once it has read its state, so closing never races that call.
  await expect.poll(() => app.evaluate(async ({ webContents }, url) => {
    const overlay = webContents.getAllWebContents().find((contents) => contents.getURL() === url);
    // OverlayHost's liveness check: executeJavaScript on the dying renderer, which reads pid 0 before isCrashed(), never settles.
    if (!overlay || overlay.isCrashed() || overlay.getOSProcessId() === 0 || overlay.isLoading()) return '';
    // Invokes are answered in order, so this one resolves after the page's own first read.
    return overlay.executeJavaScript('window.damoclesOverlay.getState().then((state) => state.locale)') as Promise<string>;
  }, OVERLAY_URL)).toBe('en');
});

test('when main is busy past the acknowledgement deadline right after asking, the overlay dialog\'s answer still counts and no OS box asks again', async ({ home, launch }) => {
  const desktop = await launch();
  const { app } = desktop;
  await expect(chatInput(await activeChat(app))).toBeVisible();
  // Blocks main once, right after it sends the first overlay request, as building the folder runtime did on a slow runner.
  await app.evaluate(({ webContents }, { url, channel, stallMs }) => {
    const overlay = webContents.getAllWebContents().find((contents) => contents.getURL() === url)!;
    const send = overlay.send.bind(overlay);
    let stalled = false;
    overlay.send = (sent: string, ...args: unknown[]): void => {
      send(sent, ...args);
      if (sent !== channel || stalled) return;
      stalled = true;
      setImmediate(() => {
        const end = Date.now() + stallMs;
        while (Date.now() < end) { /* main is busy */ }
      });
    };
  }, { url: OVERLAY_URL, channel: OVERLAY_CHANNELS.request, stallMs: OVERLAY_ACK_TIMEOUT_MS + 1000 });

  await addProject(app, home.project, true);
  await expect.poll(async () => (await shellState(app)).projects.find((p) => p.fsPath === home.project)?.trusted).toBe(true);
  expect(await askedDialogs(app)).toEqual([expect.objectContaining({ surface: 'overlay', message: expect.stringContaining(TRUST_PROMPT), answered: 'Trust Folder' })]);
  expect(await messageBoxes(app)).toEqual([]);
  await desktop.close();
  expect(logBeforeQuit(home)).not.toMatch(/did not acknowledge|ignoring an answer to a request that is not open/);
});

test('a host\'s repair and removal confirmations taller than the smallest window keep their buttons in it and scroll their text', async ({ launch }) => {
  const { app } = await launch({ env: { DAMOCLES_E2E_HOOKS: '1' } });
  await expect(chatInput(await activeChat(app))).toBeVisible();
  const overlay = await readyOverlay(app);
  // main's MIN_WINDOW_WIDTH and MIN_WINDOW_HEIGHT (window-layout-store.ts)
  await setContentSize(app, 900, 600);
  const failure = { code: 'folderNotPrivate', params: { folder: '/home/ci/.damocles', exposure: 'write', entry: '/home/ci/.damocles/hooks.json', access: 'change', whoKind: 'user', whoName: 'bob', acl: 1, sshKeys: 1 } } as const;
  const host: HostCardInfo = { hostId: 'h1', kind: 'ssh', name: 'build-01', destinationLabel: 'ci@build-01.lan', connection: 'connected', failure, signInNeeded: false, recentFolders: [], projectFolders: [], notices: [], allowBypass: false, passwordless: true, keyInstalledByDamocles: true, lingerEnabledByDamocles: true };
  const runs = Array.from({ length: 12 }, (_, index) => ({ kind: 'terminal', id: `t${index}`, title: `npm run watch-${index}`, state: 'running' } as const));
  await holdMainPushes(app, [OVERLAY_CHANNELS.connectHosts]);
  await answerOverlayCall(app, OVERLAY_CHANNELS.hostsRuns, []);
  await answerOverlayCall(app, OVERLAY_CHANNELS.hostsOperations, { hostId: 'h1', revision: 0 });
  await answerOverlayCall(app, OVERLAY_CHANNELS.hostsRemovalInfo, { runs, offerRemoveKey: true, offerDisableLinger: true, otherDevices: ['laptop'], sharedKeyHosts: Array.from({ length: 32 }, (_, index) => `gpu-${index}`), sharedKeyHostCount: 32 } satisfies RemovalInfo);
  await clickMenu(app, 'damocles.remote.connectToHost');
  await expect(overlay.getByTestId('connect-dialog')).toBeVisible();
  await toOverlay(app, OVERLAY_CHANNELS.connectHosts, [host]);
  await overlay.getByRole('button', { name: 'Details for build-01', exact: true }).click();

  for (const [opener, dialogId, cancel, confirm] of [['host-card-repair', 'repair-confirm-dialog', 'confirm-cancel', 'confirm-action'], ['remove-server', 'remove-server-dialog', 'remove-server-cancel', 'remove-server-confirm']] as const) {
    await overlay.getByTestId(opener).click();
    const dialog = overlay.locator(`[data-testid="${dialogId}"][data-state="open"]`);
    await expect(dialog.getByTestId('removal-run')).toHaveCount(runs.length);
    for (const button of [cancel, confirm]) await expect(dialog.getByTestId(button)).toBeInViewport({ ratio: 1 });
    // its text scrolls between the heading and the buttons
    expect(await dialog.evaluate((element) => [...element.children].some((part) => part.scrollHeight > part.clientHeight + 1 && getComputedStyle(part).overflowY === 'auto'))).toBe(true);
    await dialog.getByTestId(cancel).click();
    await expect(dialog).toHaveCount(0);
  }
});

test('in Greek, the dialog\'s text and buttons are Greek', async ({ home, launch }) => {
  const { app } = await launch({ args: ['--lang=el-GR'] });
  await expect((await activeChat(app)).getByPlaceholder('Ρωτήστε τον Damocles οτιδήποτε…')).toBeVisible();
  await forbidNativeBoxes(app);
  const overlay = await readyOverlay(app);

  await addProjectFromMenu(app, home.project);
  const trust = dialogIn(overlay);
  await expect(trust).toBeVisible();
  await expect(trust.getByRole('heading')).toHaveText(`Εμπιστεύεστε τους συντάκτες των αρχείων στο ${home.project};`);
  await expect(trust.getByRole('button', { name: 'Χωρίς εμπιστοσύνη' })).toBeFocused();
  await trust.getByRole('button', { name: 'Εμπιστοσύνη φακέλου' }).click();
  await expect.poll(async () => (await shellState(app)).projects.find((p) => p.fsPath === home.project)?.trusted).toBe(true);
  expect(await nativeBoxes(app)).toEqual([]);
});
