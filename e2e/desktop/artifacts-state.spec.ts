import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { logBeforeQuit, mainLog } from './support/app';
import { ARTIFACT_SCHEME, artifactTabs, chatWithSession, inArtifactView, loadedAt, send, tabStatus } from './support/artifacts';
import { chatById, expect, selectChatPage, test } from './support/fixtures';
import { seedStubModel } from './support/hermetic';
import { agentRequests, call, startOpenAIStub, type OpenAIStub } from './support/openai-stub';
import { answerConfirm, confirmDialog, menuItem, overlayMenu, readyOverlay } from './support/overlay';
import { setContentSize } from './support/settings';
import { SHELL_URL, shellPage } from './support/shell';
import { awaitCheckedTurnEnd } from './support/ui';

// A page saves state through window.damocles.state: core keeps it in the artifact's state.json, which outlives agent rewrites,
// reloads and restarts, and main forwards only calls from the view's own main frame and origin.

test.describe.configure({ timeout: 300_000 });

const MIB = 1024 * 1024;
const NAME = 'checklist';
// The page reads its state as it loads, as a page written for localStorage would.
const PAGE = (heading: string): string => [
  '<!doctype html>',
  '<html lang="en">',
  '<head><meta charset="utf-8"><title>Checklist</title></head>',
  `<body><h1 id="heading">${heading}</h1>`,
  '<script>damocles.state.get("done").then((value) => { document.body.dataset.done = JSON.stringify(value ?? null); });</script>',
  '</body></html>',
  '',
].join('\n');

const done = (app: ElectronApplication): Promise<string> => inArtifactView<string>(app, 'document.body.dataset.done ?? ""');
const stateText = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
const stateValue = (file: string): unknown => {
  const text = stateText(file);
  return text === '' ? undefined : JSON.parse(text);
};
const sizeShown = (shell: Page): Promise<string | null> => shell.getByTestId('artifact-state-size-value').textContent();
// What a rejected call shows the page: its realm's class, name and DOMException code.
const REJECTION = '(error) => [error instanceof DOMException, error instanceof TypeError, error.name, error.code ?? null]';

async function writeChecklist(app: ElectronApplication, stub: OpenAIStub, tab: Page, folder: string, heading: string, reply: string): Promise<string> {
  const page = path.join(folder, NAME, 'index.html');
  stub.replies.push(call('write', { path: page, content: PAGE(heading) }), { chunks: [reply] });
  await send(tab, `Write the checklist (${heading})`);
  await expect(tab.getByText(reply)).toBeVisible({ timeout: 60_000 });
  await awaitCheckedTurnEnd(tab);
  const shell = await shellPage(app);
  await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
  await expect.poll(() => inArtifactView<string>(app, 'document.getElementById("heading")?.textContent ?? ""')).toBe(heading);
  return page;
}

test('saved state: the page API is frozen; state survives an agent rewrite; the size shows; the quota, key rule and rate hold; Clear asks, then clears', async ({ home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    const desktop = await launch();
    const { app } = desktop;
    const { tab, folder } = await chatWithSession(app, home);
    await setContentSize(app, 1900, 1000);
    await writeChecklist(app, stub, tab, folder, 'v1', 'Made the checklist.');
    const shell = await shellPage(app);
    const stateFile = path.join(folder, NAME, 'state.json');

    // The page sees only version, state, the three page actions and tools, frozen in its own world, and no Electron or Node object.
    const shape = await inArtifactView<unknown>(app, `[
      Object.keys(damocles), Object.keys(damocles.state), Object.keys(damocles.chat), Object.keys(damocles.model), Object.keys(damocles.tools), damocles.version,
      Object.isFrozen(damocles), Object.isFrozen(damocles.state), Object.isFrozen(damocles.state.set),
      Object.isFrozen(damocles.chat), Object.isFrozen(damocles.model), Object.isFrozen(damocles.openFile), Object.isFrozen(damocles.tools),
      Object.getOwnPropertyDescriptor(window, 'damocles').writable, Object.getOwnPropertyDescriptor(window, 'damocles').configurable,
      typeof ipcRenderer, typeof require, typeof process,
      (() => { try { damocles.state.get = null; } catch {} return typeof damocles.state.get; })(),
    ]`);
    expect(shape).toEqual([['version', 'state', 'chat', 'openFile', 'model', 'tools'], ['get', 'set', 'remove', 'keys'], ['send'], ['complete'], ['call'], 1, true, true, true, true, true, true, true, false, false, 'undefined', 'undefined', 'undefined', 'function']);

    // An empty state: the page read nothing as it loaded, and the status line shows 0 bytes.
    await expect.poll(() => done(app)).toBe('null');
    await expect.poll(() => sizeShown(shell)).toBe('0 bytes');

    // A set is saved without reloading the page, and the size counts the key and the value's JSON text.
    const loaded = await loadedAt(app);
    expect(await inArtifactView<string>(app, 'damocles.state.set("done", true).then(() => "saved")')).toBe('saved');
    await expect.poll(() => stateValue(stateFile)).toEqual({ done: true });
    await expect.poll(() => sizeShown(shell)).toBe('8 bytes');
    // longer than core's reload debounce (ARTIFACT_CHANGE_DEBOUNCE_MS), so a reload the write started would have begun
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await loadedAt(app)).toBe(loaded);

    // Calls apply in the order the page made them: a get after an unawaited set reads the new value.
    expect(await inArtifactView<number>(app, 'damocles.state.set("n", 1).then(() => { damocles.state.set("n", 2); return damocles.state.get("n"); })')).toBe(2);
    expect(await inArtifactView<string[]>(app, 'damocles.state.keys()')).toEqual(expect.arrayContaining(['done', 'n']));
    expect(await inArtifactView<string>(app, 'damocles.state.remove("n").then(() => damocles.state.get("n")).then((value) => String(value))')).toBe('undefined');

    // The agent rewriting index.html reloads the page, which reads the state it saved.
    await writeChecklist(app, stub, tab, folder, 'v2', 'Rewrote the checklist.');
    await expect.poll(() => done(app)).toBe('true');
    // The agent can read state.json; its guidance names the API and the file.
    expect(JSON.stringify(agentRequests(stub).at(-1)!.body)).toContain('damocles.state');

    // A key past 1024 characters is refused with a TypeError and saves nothing.
    expect(await inArtifactView<unknown>(app, `damocles.state.set("k".repeat(1025), 1).then(() => "saved", ${REJECTION})`)).toEqual([false, true, 'TypeError', null]);

    // A 4 MiB value in a state holding one small key is kept.
    expect(await inArtifactView<string>(app, `damocles.state.set("big", "x".repeat(${4 * MIB})).then(() => "kept", ${REJECTION})`)).toBe('kept');
    await expect.poll(() => stateText(stateFile).includes('"big"'), { timeout: 10_000 }).toBe(true);
    const before = fs.readFileSync(stateFile);

    // A set that would take the artifact past 5 MiB rejects as localStorage does, from core, and leaves state.json byte for byte.
    expect(await inArtifactView<unknown>(app, `damocles.state.set("more", "y".repeat(${2 * MIB})).then(() => "kept", ${REJECTION})`)).toEqual([true, false, 'QuotaExceededError', 22]);
    // One past the quota on its own is refused before it leaves the page.
    expect(await inArtifactView<unknown>(app, `damocles.state.set("huge", "z".repeat(${5 * MIB})).then(() => "kept", ${REJECTION})`)).toEqual([true, false, 'QuotaExceededError', 22]);
    // Core answers a set only once its write is decided, so the refusals leave nothing pending.
    expect(fs.readFileSync(stateFile).equals(before)).toBe(true);

    // A flood of calls is rate-limited, and main logs the view's first overflow once (counted once the app quit).
    const refused = await inArtifactView<number>(app, 'Promise.allSettled(Array.from({ length: 200 }, () => damocles.state.get("done"))).then((all) => all.filter((each) => each.status === "rejected").length)');
    expect(refused).toBeGreaterThan(100);
    const overflows = (log: string): number => log.split('passed its saved state call rate').length - 1;
    await expect.poll(() => overflows(mainLog(home)), { timeout: 10_000 }).toBe(1);
    expect(await inArtifactView<number>(app, 'Promise.allSettled(Array.from({ length: 200 }, () => damocles.state.get("done"))).then((all) => all.filter((each) => each.status === "rejected").length)')).toBeGreaterThan(100);

    // More > Clear saved state asks first, Cancel focused; a Cancel keeps the state.
    const sizeBeforeClear = await sizeShown(shell);
    await shell.getByRole('button', { name: 'More actions' }).click();
    let overlay = await readyOverlay(app);
    await expect(overlayMenu(overlay)).toBeVisible();
    await menuItem(overlay, 'clearState').click();
    await expect(confirmDialog(overlay)).toBeVisible();
    await expect(confirmDialog(overlay).getByTestId('overlay-confirm-cancel')).toBeFocused();
    await answerConfirm(app, false);
    // a Cancel sends main nothing, so no event ends this window
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(stateValue(stateFile)).toMatchObject({ done: true });
    expect(await sizeShown(shell)).toBe(sizeBeforeClear);

    // Confirmed, the state is gone, the size shows 0 bytes, and the page loads again with nothing saved.
    await shell.getByRole('button', { name: 'More actions' }).click();
    overlay = await readyOverlay(app);
    await menuItem(overlay, 'clearState').click();
    await answerConfirm(app, true);
    await expect.poll(() => stateValue(stateFile)).toEqual({});
    await expect.poll(() => sizeShown(shell)).toBe('0 bytes');
    await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
    await expect.poll(() => done(app)).toBe('null');

    await desktop.close();
    expect(overflows(logBeforeQuit(home))).toBe(1);
  } finally {
    await stub.close();
  }
});

type Reply = { readonly result?: unknown; readonly error?: unknown } | 'no reply';

test('saved state survives an app restart; main refuses a call from another frame, another origin or another view', async ({ home, launch }) => {
  const stub = await startOpenAIStub();
  try {
    seedStubModel(home, stub.baseUrl);
    let desktop = await launch();
    const { tab, folder } = await chatWithSession(desktop.app, home);
    await writeChecklist(desktop.app, stub, tab, folder, 'v1', 'Made the checklist.');
    const stateFile = path.join(folder, NAME, 'state.json');
    expect(await inArtifactView<string>(desktop.app, 'damocles.state.set("done", true).then(() => "saved")')).toBe('saved');
    await expect.poll(() => stateValue(stateFile)).toEqual({ done: true });
    await desktop.close();

    desktop = await launch();
    const app = desktop.app;
    await selectChatPage(app, await chatById(app, path.basename(folder)));
    const shell = await shellPage(app);
    await expect(artifactTabs(shell)).toHaveCount(1);
    await artifactTabs(shell).click();
    await expect(tabStatus(shell)).toHaveAttribute('data-status', 'ready', { timeout: 30_000 });
    await expect.poll(() => done(app)).toBe('true');

    // Calls handed straight to main's handler: the view's own main frame is answered; any other sender is refused.
    const replies = await app.evaluate(async ({ ipcMain, webContents }, [scheme, shellUrl]) => {
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (event: unknown, ...args: unknown[]) => unknown> })._invokeHandlers;
      const handler = handlers.get('damocles:artifact-page:call')!;
      const all = webContents.getAllWebContents().filter((contents) => !contents.isDestroyed());
      const view = all.find((contents) => contents.getURL().startsWith(scheme))!;
      const shellContents = all.find((contents) => contents.getURL().startsWith(shellUrl))!;
      const frameOf = (contents: Electron.WebContents) => {
        const main = contents.mainFrame;
        return { detached: main.detached, processId: main.processId, routingId: main.routingId, url: main.url, origin: main.origin };
      };
      // Electron's invoke dispatcher awaits the handler and replies with its result or its error.
      const ask = (sender: Electron.WebContents, senderFrame: unknown): Promise<Reply> => Promise.race([
        Promise.resolve().then(() => handler({ sender, senderFrame }, { op: 'state.keys', args: [] })).then((result): Reply => ({ result }), (error: unknown): Reply => ({ error: String(error) })),
        new Promise<Reply>((resolve) => setTimeout(() => resolve('no reply'), 5_000)),
      ]);
      const own = frameOf(view);
      const other = `${scheme}//${'0'.repeat(32)}`;
      return {
        own: await ask(view, own),
        subframe: await ask(view, { ...own, routingId: own.routingId + 1 }),
        otherOrigin: await ask(view, { ...own, url: `${other}/index.html`, origin: other }),
        detached: await ask(view, { ...own, detached: true }),
        shell: await ask(shellContents, frameOf(shellContents)),
      };
    }, [ARTIFACT_SCHEME, SHELL_URL] as const);
    expect(replies.own).toEqual({ result: { ok: true, value: ['done'] } });
    for (const refused of [replies.subframe, replies.otherOrigin, replies.detached, replies.shell]) {
      expect(refused).toEqual({ result: { ok: false, error: 'unavailable' } });
    }
    await expect.poll(() => mainLog(home)).toContain('not its main frame');
    expect(mainLog(home)).toContain('another origin');
    expect(mainLog(home)).toContain('a frame that is gone');
    expect(mainLog(home)).toContain('not a live artifact view');
    // The token is the view's origin, so no refusal logs it.
    expect(mainLog(home)).not.toContain('0'.repeat(32));
  } finally {
    await stub.close();
  }
});
