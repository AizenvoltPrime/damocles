import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { chatById } from '../desktop/support/fixtures';
import { shellState } from '../desktop/support/shell';
import { clickChat, listChats, readyShell } from '../desktop/support/shell-ui';
import { awaitTurnEnd, chatInput } from '../desktop/support/ui';
import type { HermeticHome } from '../desktop/support/hermetic';
import { shutdownHostDaemon } from './support/daemon-teardown';
import { addHost, expect, hostState, openRemoteFolder, remoteEnv, remoteProjectKey, SSH_TAG, test } from './support/remote';
import { exited, requestQuit } from './support/remote-runs';
import { namedConversation, newRemoteChat, startTargetStub } from './support/target-agent';

// A remote new chat's draft lives on this computer and survives a relaunch; its text reaches the host's daemon only when sent.

const APP = '/srv/app';
const CHECKED = { timeout: 60_000 };

type DraftHooks = { __damoclesE2e: { flushDrafts(): Promise<void>; sentToDaemon(authority: string, text: string): boolean } };
const flushDrafts = (app: ElectronApplication): Promise<void> => app.evaluate(() => (globalThis as unknown as DraftHooks).__damoclesE2e.flushDrafts());
// every byte this run of the app wrote to the host's daemon, on every channel, searched for the text
const sentToDaemon = (app: ElectronApplication, authority: string, text: string): Promise<boolean> =>
  app.evaluate((_electron, [key, marker]) => (globalThis as unknown as DraftHooks).__damoclesE2e.sentToDaemon(key, marker), [authority, text] as const);

// Every byte the app wrote to the host's daemon in every run so far, as the e2e hooks append them, read once the app exited.
function sentFile(home: HermeticHome, authority: string): Buffer {
  const file = path.join(home.userData, 'e2e-sent', `${encodeURIComponent(authority)}.bin`);
  return fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
}

// The draft files main wrote, read as text: the marker is in one of them once main stored it.
function storedDrafts(home: HermeticHome): string {
  const dir = path.join(home.userData, 'drafts');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => fs.readFileSync(path.join(dir, name), 'utf8')).join('\n') : '';
}

async function typed(tab: Page, text: string): Promise<void> {
  await chatInput(tab).fill(text);
  await expect(chatInput(tab)).toHaveValue(text);
}

test('a remote new chat\'s draft survives a relaunch, and its text reaches the host\'s daemon only once it is sent', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  const stub = await startTargetStub(home, fixture);
  try {
    // the bytes the app writes to the daemon are recorded only for this spec
    const env = { env: { ...remoteEnv(ssh, mirror), DAMOCLES_E2E_RECORD_SENT: '1' } };
    const marker = `remote-draft-marker-${Date.now()}`;
    const first = await launch(env);
    const hostId = await addHost(first.app, { alias: 'prod-1', name: 'prod-1' });
    const authority = `ssh+${hostId}`;
    await openRemoteFolder(first.app, hostId, APP);
    const key = await remoteProjectKey(first.app, { authorityKey: authority }, APP);
    const tab = await newRemoteChat(first.app, key);
    // the host's core has started the chat's session, so this computer keeps the chat's record
    await namedConversation(tab);
    const chatId = (await shellState(first.app)).selected.chatId!;
    expect(chatId.startsWith('new:')).toBe(true);
    await typed(tab, marker);
    await flushDrafts(first.app);
    await expect.poll(() => storedDrafts(home), CHECKED).toContain(marker);
    expect(await sentToDaemon(first.app, authority, marker)).toBe(false);
    await requestQuit(first.app);
    await exited(first);
    // the quit's own writes (the seal, the close questions, the chats closing) carry no draft either
    expect(sentFile(home, authority).length).toBeGreaterThan(0);
    expect(sentFile(home, authority).includes(Buffer.from(marker))).toBe(false);

    const second = await launch(env);
    await remoteProjectKey(second.app, { authorityKey: authority }, APP);
    const shell = await readyShell(second.app);
    await shell.evaluate((project) => window.damoclesShell!.selectProject(project), key);
    await expect.poll(() => hostState(second.app, hostId), { timeout: 120_000 }).toBe('connected');
    await expect.poll(async () => (await listChats(second.app, key)).chats.map((chat) => chat.id), CHECKED).toContain(chatId);
    await clickChat(shell, chatId);
    await expect.poll(async () => (await shellState(second.app)).selected.chatId, CHECKED).toBe(chatId);
    const again = await chatById(second.app, chatId);
    await expect(chatInput(again)).toHaveValue(marker, CHECKED);
    expect(await sentToDaemon(second.app, authority, marker)).toBe(false);

    // the same probe sees the text once it is sent, so its silence above is the guarantee and not a blind spot
    await chatInput(again).press('Enter');
    await expect(again.getByText(`Echo: ${marker}`, { exact: true })).toBeVisible(CHECKED);
    await awaitTurnEnd(again);
    expect(await sentToDaemon(second.app, authority, marker)).toBe(true);
    expect(sentFile(home, authority).includes(Buffer.from(marker))).toBe(true);
    await shutdownHostDaemon(second.app, hostId, fixture);
  } finally {
    await stub.close();
  }
});
