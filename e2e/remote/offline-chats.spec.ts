import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { filesUnder } from '../desktop/support/loopback';
import { sendPrompt } from '../desktop/support/loopback-agent';
import type { StubReply } from '../desktop/support/openai-stub';
import { quickPick } from '../desktop/support/editor';
import { overlayPage, pressKeys, PRIMARY, recordedPopupToasts, recordToasts, shellPage, shellState } from '../desktop/support/shell';
import { chatRow, listChats } from '../desktop/support/shell-ui';
import { awaitTurnEnd, chatInput, postFromWebview } from '../desktop/support/ui';
import { shutdownHostDaemon } from './support/daemon-teardown';
import { hideSidebar } from './support/banners';
import { activeChat } from '../desktop/support/fixtures';
import { addHost, expect, hostState, lastConnectStep, openRemoteFolder, remoteEnv, remoteProjectKey, SSH_TAG, test } from './support/remote';
import { newRemoteChat, startTargetStub } from './support/target-agent';

const APP = '/srv/app';
// session-title.ts TITLE_OUTPUT_TOOL
const TITLE_TOOL = 'set_session_title';
const FIRST = 'Mirrored Offline Chat';
const SECOND = 'Second Mirrored Chat';
const REFUSED = 'prod-1 is not connected, so its chats are read-only until it connects.';
// AllowYoloDialog.vue INPUT_PROTECTION_MS: Allow ignores input this long after the question shows
const INPUT_PROTECTION_MS = 500;

const titled = (title: string): StubReply => ({ chunks: [], toolCalls: [{ name: TITLE_TOOL, arguments: { title } }] });

/** Every mirrored file of the host with a hash of its bytes and its mtime, keyed by its path under the mirror. */
function mirrorState(root: string): Record<string, string> {
  return Object.fromEntries(filesUnder(root).map((file) => {
    const full = path.join(root, ...file.split('/'));
    return [file, `${createHash('sha256').update(fs.readFileSync(full)).digest('hex')} ${fs.statSync(full).mtimeMs}`];
  }));
}

/** Whether some mirrored session file holds every one of `needles`, together across the mirror. */
function mirrorHolds(root: string, needles: readonly string[]): boolean {
  const text = filesUnder(root).filter((file) => file.endsWith('.jsonl')).map((file) => fs.readFileSync(path.join(root, ...file.split('/')), 'utf8')).join('\n');
  return needles.every((needle) => text.includes(needle));
}

/** The visible chat page that shows `text`. */
async function chatShowing(app: ElectronApplication, text: string): Promise<Page> {
  let found: Page | undefined;
  await expect.poll(async () => {
    found = undefined;
    for (const page of app.windows().filter((candidate) => !candidate.isClosed() && candidate.url().includes('/panel/'))) {
      if (await page.getByText(text, { exact: true }).isVisible()) found = page;
    }
    return found !== undefined;
  }, { timeout: 60_000 }).toBe(true);
  return found!;
}

test('with the host offline its project lists the chats of the session mirror with their titles, opening one shows its read-only transcript, and nothing writes the mirror', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  const stub = await startTargetStub(home, fixture);
  try {
    const env = { env: remoteEnv(ssh, mirror) };
    const first = await launch(env);
    const hostId = await addHost(first.app, { alias: 'prod-1', name: 'prod-1' });
    const key = await openRemoteFolder(first.app, hostId, APP);
    await remoteProjectKey(first.app, { authorityKey: `ssh+${hostId}` }, APP);
    const mirrorRoot = path.join(home.userData, 'remote', hostId, 'mirror');
    const shell = await shellPage(first.app);
    const titleOf = async (title: string): Promise<string | undefined> => (await listChats(first.app, key)).chats.find((chat) => chat.title === title)?.id;

    // Two titled chats on the target; the first gets one more turn last, whose settle syncs the mirror with both titles.
    stub.subCallReplies.set(TITLE_TOOL, [titled(FIRST), titled(SECOND)]);
    const chatA = await newRemoteChat(first.app, key);
    await sendPrompt(chatA, 'First turn');
    await expect(chatA.getByText('Echo: First turn', { exact: true })).toBeVisible({ timeout: 60_000 });
    await awaitTurnEnd(chatA);
    await expect.poll(() => titleOf(FIRST), { timeout: 60_000 }).toBeDefined();
    const chatB = await newRemoteChat(first.app, key);
    await sendPrompt(chatB, 'Other chat');
    await expect(chatB.getByText('Echo: Other chat', { exact: true })).toBeVisible({ timeout: 60_000 });
    await awaitTurnEnd(chatB);
    await expect.poll(() => titleOf(SECOND), { timeout: 60_000 }).toBeDefined();
    const idA = (await titleOf(FIRST))!;
    const idB = (await titleOf(SECOND))!;
    expect(await shell.evaluate((id) => window.damoclesShell!.selectChat(id), idA)).toEqual({ ok: true });
    const again = await chatShowing(first.app, 'Echo: First turn');
    await sendPrompt(again, 'Second turn');
    await expect(again.getByText('Echo: Second turn', { exact: true })).toBeVisible({ timeout: 60_000 });
    await awaitTurnEnd(again);
    await expect.poll(() => mirrorHolds(mirrorRoot, [FIRST, SECOND, 'Echo: Second turn', 'Echo: Other chat']), { timeout: 60_000 }).toBe(true);
    // the other chat is the one the next launch restores, so the first opens from the list only
    expect(await shell.evaluate((id) => window.damoclesShell!.selectChat(id), idB)).toEqual({ ok: true });
    await chatShowing(first.app, 'Echo: Other chat');
    await shutdownHostDaemon(first.app, hostId, fixture);
    await first.close();
    const mirrored = mirrorState(mirrorRoot);

    // The host is unreachable: its project lists the mirrored chats with their titles, the one with the latest turn first.
    await fixture.stopSshd();
    const second = await launch(env);
    const app = second.app;
    const relaunched = await shellPage(app);
    await expect.poll(async () => (await lastConnectStep(app, hostId))?.step, { timeout: 60_000 }).toBe('failed');
    await relaunched.evaluate((projectKey) => window.damoclesShell!.selectProject(projectKey), key);
    // chat A's New Chat took the empty new chat the folder opened, so none is left beside the mirrored chats
    await expect.poll(async () => (await listChats(app, key)).chats.map((chat) => [chat.id.startsWith('new:'), chat.title]), { timeout: 60_000 }).toEqual([[false, FIRST], [false, SECOND]]);
    const offlineA = (await listChats(app, key)).chats.find((chat) => chat.title === FIRST)!;
    await expect(chatRow(relaunched, offlineA.id).getByTestId('chat-title')).toHaveText(FIRST);
    expect(await hostState(app, hostId)).not.toBe('connected');

    // A mirrored row offers only Open: no rename, tag or delete on its row, and main refuses them and any worktree work.
    expect(offlineA.actions).toEqual([]);
    await chatRow(relaunched, offlineA.id).hover();
    for (const action of ['rename', 'tag', 'delete']) await expect(chatRow(relaunched, offlineA.id).getByTestId(`chat-action-${action}`)).toHaveCount(0);
    await recordToasts(app);
    expect(await relaunched.evaluate((id) => window.damoclesShell!.renameChat(id, 'Renamed offline'), offlineA.id)).toEqual({ ok: false, reason: 'failed' });
    expect(await relaunched.evaluate((id) => window.damoclesShell!.deleteChat(id), offlineA.id)).toEqual({ ok: false, reason: 'failed' });
    await relaunched.evaluate((projectKey) => window.damoclesShell!.worktreeFinish({ projectKey, worktreeId: 'a1b2c3d4', action: 'apply' }), key);
    await relaunched.evaluate((projectKey) => window.damoclesShell!.newChatInWorktree({ projectKey, worktreeId: 'a1b2c3d4' }), key);
    await expect.poll(async () => (await recordedPopupToasts(app)).filter((toast) => JSON.stringify(toast.body).includes(REFUSED)).length).toBe(4);

    // Opening one shows its whole transcript, read-only, with the outage named in place of the composer.
    await chatRow(relaunched, offlineA.id).click();
    const transcript = await chatShowing(app, 'Echo: Second turn');
    await expect(transcript.getByText('Echo: First turn', { exact: true })).toBeVisible();
    await expect(transcript.getByTestId('chat-header-title')).toHaveText(FIRST);
    // the reconnect loop retries the host behind the banner's countdown, which the sidebar's notices card names while it shows
    await expect(relaunched.getByTestId('sidebar-notices').getByTestId('connection-banner')).toBeVisible();
    await expect(transcript.getByTestId('chat-connection-banner')).toHaveCount(0);
    await hideSidebar(app);
    await expect(transcript.getByTestId('chat-connection-banner')).toContainText(/Reconnecting to prod-1 in \d+ s/);
    // the outage banner sits under the header, which keeps the pane's top
    expect((await transcript.getByTestId('chat-header').boundingBox())?.y).toBe(0);
    await expect(transcript.getByTestId('composer-offline')).toContainText('prod-1 is offline');
    await expect(chatInput(transcript)).toHaveCount(0);

    // The Chat menu's features need the chat's core, which the transcript has none of, so the menu and the palette disable them.
    const menuEnabled = (id: string) => app.evaluate(({ Menu }, itemId) => Menu.getApplicationMenu()?.getMenuItemById(itemId)?.enabled, id);
    for (const id of ['damocles.chat.tools', 'damocles.chat.memory', 'damocles.chat.rewind', 'damocles.chat.openSessionLog']) await expect.poll(() => menuEnabled(id)).toBe(false);
    const overlay = await overlayPage(app);
    await pressKeys(app, '/shell/', 'P', [PRIMARY, 'shift']);
    await expect(quickPick(overlay)).toBeVisible();
    await overlay.getByTestId('quick-pick-input').fill('>Tools');
    await expect(overlay.locator('[data-testid="quick-pick-item"][data-item-id="damocles.chat.tools"]')).toHaveAttribute('aria-disabled', 'true');
    await overlay.keyboard.press('Escape');
    await expect(quickPick(overlay)).toHaveCount(0);

    // Listing and reading the mirror changed none of its files.
    await second.close();
    expect(mirrorState(mirrorRoot)).toEqual(mirrored);
  } finally {
    await stub.close();
  }
});

// A remote new chat parks like a local one, this computer keeps it across a relaunch, and selecting it while its host is
// away connects the host, as an offline star does, then restores it with its mode and YOLO.
test('a parked remote new chat stays listed across a relaunch with its host offline, and selecting it connects the host and brings it back in its mode and YOLO', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  const stub = await startTargetStub(home, fixture);
  try {
    const env = { env: remoteEnv(ssh, mirror) };
    const first = await launch(env);
    const hostId = await addHost(first.app, { alias: 'prod-1', name: 'prod-1' });
    const key = await openRemoteFolder(first.app, hostId, APP);
    await remoteProjectKey(first.app, { authorityKey: `ssh+${hostId}` }, APP);
    const shell = await shellPage(first.app);

    const stored = await newRemoteChat(first.app, key);
    await sendPrompt(stored, 'Stored turn');
    await expect(stored.getByText('Echo: Stored turn', { exact: true })).toBeVisible({ timeout: 60_000 });
    await awaitTurnEnd(stored);
    await expect.poll(async () => (await shellState(first.app)).selected.chatId?.startsWith('new:'), { timeout: 60_000 }).toBe(false);
    const storedId = (await shellState(first.app)).selected.chatId!;

    const fresh = await newRemoteChat(first.app, key);
    const freshId = (await shellState(first.app)).selected.chatId!;
    expect(freshId.startsWith('new:')).toBe(true);
    await postFromWebview(fresh, { type: 'setPermissionMode', mode: 'plan' });
    await expect(fresh.getByTestId('composer-mode')).toHaveAccessibleName(/^Plan mode/);
    // YOLO on, which the park keeps; a host that refuses YOLO asks to allow it first
    const yolo = fresh.getByTestId('composer-yolo');
    const locked = (await yolo.getAttribute('data-locked')) !== null;
    await yolo.click();
    if (locked) {
      const overlay = await overlayPage(first.app);
      await expect(overlay.getByTestId('allow-yolo')).toBeVisible();
      await overlay.waitForTimeout(INPUT_PROTECTION_MS);
      await overlay.getByTestId('allow-yolo-accept').click();
    }
    await expect(yolo).toHaveAttribute('aria-pressed', 'true');

    // leaving it parks it on this computer
    expect(await shell.evaluate((id) => window.damoclesShell!.selectChat(id), storedId)).toEqual({ ok: true });
    await expect.poll(async () => (await listChats(first.app, key)).chats.find((chat) => chat.id === freshId)?.loaded, { timeout: 60_000 }).toBe(false);
    await shutdownHostDaemon(first.app, hostId, fixture);
    await first.close();

    // a relaunch with the host unreachable still lists it
    await fixture.stopSshd();
    const second = await launch(env);
    const app = second.app;
    const relaunched = await shellPage(app);
    await expect.poll(async () => (await lastConnectStep(app, hostId))?.step, { timeout: 60_000 }).toBe('failed');
    await relaunched.evaluate((projectKey) => window.damoclesShell!.selectProject(projectKey), key);
    await expect.poll(async () => (await listChats(app, key)).chats.find((chat) => chat.id === freshId)?.loaded, { timeout: 60_000 }).toBe(false);
    await expect(chatRow(relaunched, freshId)).toBeVisible();

    // selecting it while the host is away connects the host, then restores it
    await fixture.startSshd();
    expect(await hostState(app, hostId)).not.toBe('connected');
    await chatRow(relaunched, freshId).click();
    await expect.poll(() => hostState(app, hostId), { timeout: 120_000 }).toBe('connected');
    await expect.poll(async () => (await shellState(app)).selected.chatId, { timeout: 120_000 }).toBe(freshId);
    await expect.poll(async () => (await listChats(app, key)).chats.find((chat) => chat.id === freshId)?.loaded, { timeout: 60_000 }).toBe(true);
    const back = await activeChat(app);
    await expect(chatInput(back)).toBeVisible();
    await expect(back.getByTestId('composer-mode')).toHaveAccessibleName(/^Plan mode/);
    await expect(back.getByTestId('composer-yolo')).toHaveAttribute('aria-pressed', 'true');
    await second.close();
  } finally {
    await stub.close();
  }
});
