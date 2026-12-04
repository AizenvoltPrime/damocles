import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { activeChat, nextChat } from '../desktop/support/fixtures';
import { chatRequests, type OpenAIStub } from '../desktop/support/openai-stub';
import { sendPrompt } from '../desktop/support/loopback-agent';
import { shellPage } from '../desktop/support/shell';
import { awaitTurnEnd } from '../desktop/support/ui';
import { optIn } from '../desktop/support/worktree-chat';
import { daemonPids, shutdownHostDaemon } from './support/daemon-teardown';
import { expect, test } from './support/flaky';
import { addHost, openRemoteFolder, remoteEnv, remoteHosts, remoteProjectKey, SSH_TAG } from './support/remote';
import { chatShowing } from './support/remote-runs';
import { TARGET_HOME, TARGET_USER, type SshdFixture } from './support/sshd';
import { namedConversation, newRemoteChat, startTargetStub } from './support/target-agent';

const APP = '/srv/app';
const REPO = `${TARGET_HOME}/acme`;

interface WorktreeRecord {
  readonly id: string;
  readonly kind: 'chat' | 'adopted';
  readonly projectPath?: string;
  readonly workingFolder: string;
  readonly deletedAt?: number;
}

/** A git repository at `folder` on the target, with one commit, so its chats can opt into a worktree. */
async function targetRepo(fixture: Pick<SshdFixture, 'sh'>, folder: string): Promise<void> {
  await fixture.sh([
    "git config --global user.name 'E2E Dev'",
    'git config --global user.email dev@prod-1.invalid',
    `git init -q -b main '${folder}'`,
    `cd '${folder}'`,
    'mkdir src && echo one > src/a.txt && git add -A && git commit -q -m init',
  ].join(' && '), TARGET_USER);
}

/** The target's worktree registry records (core's registry.json). */
async function targetRegistry(fixture: Pick<SshdFixture, 'sh'>): Promise<WorktreeRecord[]> {
  const text = await fixture.sh(`f=${TARGET_HOME}/.damocles/worktrees/registry.json; [ -f "$f" ] && cat "$f" || true`, TARGET_USER);
  return text.trim() === '' ? [] : (JSON.parse(text) as { records?: WorktreeRecord[] }).records ?? [];
}
const QUEUED = 'Queued · sends when prod-1 reconnects';
const NOT_SENT = 'Not sent: this chat moved to another conversation';
// a conversation id no chat shows: what a page names after its chat moved on elsewhere
const ELSEWHERE = '0198c0de-0000-7000-8000-00000000e15e';

const chips = (tab: Page): Locator => tab.getByTestId('held-message');
const chip = (tab: Page, text: string): Locator => chips(tab).filter({ hasText: text });

const textOf = (content: unknown): string =>
  typeof content === 'string' ? content : Array.isArray(content) ? (content as Array<{ text?: string }>).map((part) => part.text ?? '').join('') : '';

/**
 * The user messages of the conversation as the agent's latest turn sent it, in order: everything that reached the model,
 * whether a queued message started its own turn or joined the running one. A sub-call (the title) offers one tool and is left out.
 */
function sentTexts(stub: OpenAIStub): string[] {
  const turns = chatRequests(stub).map((request) => request.body as { messages?: Array<{ role: string; content: unknown }>; tools?: unknown[] }).filter((body) => body.tools?.length !== 1);
  return (turns.at(-1)?.messages ?? []).filter((message) => message.role === 'user').map((message) => textOf(message.content));
}

async function chatWithOneTurn(app: ElectronApplication, stub: OpenAIStub): Promise<{ readonly hostId: string; readonly tab: Page }> {
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  const key = await openRemoteFolder(app, hostId, APP);
  await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
  const tab = await newRemoteChat(app, key);
  await sendPrompt(tab, 'Online first');
  await expect(tab.getByText('Echo: Online first', { exact: true })).toBeVisible({ timeout: 60_000 });
  await awaitTurnEnd(tab);
  expect(sentTexts(stub)).toEqual(['Online first']);
  return { hostId, tab };
}

test('messages typed while the host is away queue as chips, Cancel removes one, and on reconnect the rest send in order', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, proxied }) => {
  test.setTimeout(600_000);
  const target = await proxied('prod-1');
  const stub = await startTargetStub(home, target.fixture);
  try {
    const { app } = await launch({ env: remoteEnv(ssh, mirror) });
    const { hostId, tab } = await chatWithOneTurn(app, stub);

    target.proxy.refuse();
    await expect(tab.getByTestId('chat-connection-banner')).toBeVisible({ timeout: 30_000 });
    for (const text of ['Queued one', 'Queued two', 'Queued three']) await sendPrompt(tab, text);
    await expect(chips(tab)).toHaveCount(3);
    for (const text of ['Queued one', 'Queued two', 'Queued three']) {
      await expect(chip(tab, text)).toContainText(QUEUED);
      await expect(chip(tab, text)).toHaveAttribute('data-status', 'queued');
    }
    await expect(tab.getByTestId('held-messages-announcement')).toContainText('Message queued until prod-1 reconnects');
    await chip(tab, 'Queued two').getByTestId('held-message-cancel').click();
    await expect(chips(tab)).toHaveCount(2);
    // nothing left this computer while the host was away
    expect(sentTexts(stub)).toEqual(['Online first']);

    target.proxy.restore();
    await expect(tab.getByText('Echo: Queued three', { exact: true })).toBeVisible({ timeout: 120_000 });
    await awaitTurnEnd(tab);
    await expect(chips(tab)).toHaveCount(0);
    expect(sentTexts(stub)).toEqual(['Online first', 'Queued one', 'Queued three']);
    await expect(tab.getByText('Echo: Queued two', { exact: true })).toHaveCount(0);
    await shutdownHostDaemon(app, hostId, target.fixture);
  } finally {
    await stub.close();
  }
});

// The daemon restarts while the host is away, so the next connection attaches fresh and the new chat reopens on a new core under
// a new session: the same empty chat, which takes every message it held.
test('messages a new chat held while the host was away send to it in order after a daemon restart reopens it', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, proxied }) => {
  test.setTimeout(600_000);
  const target = await proxied('prod-1');
  const stub = await startTargetStub(home, target.fixture);
  try {
    const { app } = await launch({ env: remoteEnv(ssh, mirror) });
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    const key = await openRemoteFolder(app, hostId, APP);
    const tab = await newRemoteChat(app, key);
    // what it holds names the new chat's session, which ends with the daemon
    const typedIn = await namedConversation(tab);

    target.proxy.refuse();
    await expect(tab.getByTestId('chat-connection-banner')).toBeVisible({ timeout: 30_000 });
    for (const text of ['New chat one', 'New chat two']) await sendPrompt(tab, text);
    await expect(chips(tab)).toHaveCount(2);
    const [pid] = await daemonPids(target.fixture);
    await target.fixture.sh(`kill -KILL ${pid}`);
    await expect.poll(() => daemonPids(target.fixture), { timeout: 30_000 }).not.toContain(pid);
    target.proxy.restore();
    await expect.poll(() => tab.isClosed(), { timeout: 120_000 }).toBe(true);

    const reopened = await chatShowing(app, 'New chat one');
    await expect(reopened.getByText('Echo: New chat two', { exact: true })).toBeVisible({ timeout: 120_000 });
    expect(await namedConversation(reopened)).not.toBe(typedIn);
    await awaitTurnEnd(reopened);
    await expect(chips(reopened)).toHaveCount(0);
    expect(sentTexts(stub)).toEqual(['New chat one', 'New chat two']);
    await shutdownHostDaemon(app, hostId, target.fixture);
  } finally {
    await stub.close();
  }
});

// D62: the chat reopens in its chat worktree, so what it held edits the worktree and never the project's own checkout.
test('a message a new chat in a worktree held while the host was away sends to it in that worktree after a daemon restart reopens it', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, proxied }) => {
  test.setTimeout(900_000);
  const target = await proxied('prod-1');
  await targetRepo(target.fixture, REPO);
  const stub = await startTargetStub(home, target.fixture);
  try {
    const { app } = await launch({ env: remoteEnv(ssh, mirror) });
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    const key = await openRemoteFolder(app, hostId, REPO);
    await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, REPO);
    // a chat that opts in makes the chat worktree the new chat starts in
    const optedIn = await optIn(app);
    await sendPrompt(optedIn, 'Make the worktree');
    await expect(optedIn.getByText('Echo: Make the worktree', { exact: true })).toBeVisible({ timeout: 60_000 });
    await awaitTurnEnd(optedIn);
    let worktree: WorktreeRecord | undefined;
    await expect.poll(async () => (worktree = (await targetRegistry(target.fixture)).find((record) => record.kind === 'chat' && record.projectPath === REPO && record.deletedAt === undefined)), { timeout: 30_000 }).toBeDefined();
    const known = [await activeChat(app), ...app.windows()];
    await (await shellPage(app)).evaluate((request) => window.damoclesShell!.newChatInWorktree(request), { projectKey: key, worktreeId: worktree!.id });
    const tab = await nextChat(app, known);
    await expect(tab.getByTestId('chat-header-worktree')).toBeVisible({ timeout: 60_000 });
    // what it holds names the new chat's session, which ends with the daemon
    const typedIn = await namedConversation(tab);

    target.proxy.refuse();
    await expect(tab.getByTestId('chat-connection-banner')).toBeVisible({ timeout: 30_000 });
    await sendPrompt(tab, 'Refactor the auth module');
    await expect(chips(tab)).toHaveCount(1);
    const [pid] = await daemonPids(target.fixture);
    await target.fixture.sh(`kill -KILL ${pid}`);
    await expect.poll(() => daemonPids(target.fixture), { timeout: 30_000 }).not.toContain(pid);
    target.proxy.restore();
    await expect.poll(() => tab.isClosed(), { timeout: 120_000 }).toBe(true);

    const reopened = await chatShowing(app, 'Refactor the auth module');
    await expect(reopened.getByText('Echo: Refactor the auth module', { exact: true })).toBeVisible({ timeout: 120_000 });
    await awaitTurnEnd(reopened);
    await expect(chips(reopened)).toHaveCount(0);
    expect(await namedConversation(reopened)).not.toBe(typedIn);
    await expect(reopened.getByTestId('chat-header-worktree')).toBeVisible();
    // the turn the held message started ran in the worktree (a sub-call offers one tool and is left out)
    const turns = chatRequests(stub).map((request) => request.body as { tools?: unknown[] }).filter((body) => body.tools?.length !== 1).map((body) => JSON.stringify(body)).filter((body) => body.includes('Refactor the auth module'));
    expect(turns.length).toBeGreaterThan(0);
    expect(turns.every((body) => body.includes(`Primary working directory: ${worktree!.workingFolder}`))).toBe(true);
    await shutdownHostDaemon(app, hostId, target.fixture);
  } finally {
    await stub.close();
  }
});

test('a queued message whose chat moved to another conversation shows the not-sent chip on reconnect and appends nothing', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, proxied }) => {
  test.setTimeout(600_000);
  const target = await proxied('prod-1');
  const stub = await startTargetStub(home, target.fixture);
  try {
    const env = { env: remoteEnv(ssh, mirror) };
    const first = await launch(env);
    const { tab } = await chatWithOneTurn(first.app, stub);
    target.proxy.refuse();
    await expect(tab.getByTestId('chat-connection-banner')).toBeVisible({ timeout: 30_000 });
    await sendPrompt(tab, 'Meant for the old conversation');
    await expect(chip(tab, 'Meant for the old conversation')).toContainText(QUEUED);
    await first.close();

    // The entry kept across the relaunch names the conversation the page showed; here that chat moved on, so it names
    // another one, as when the chat went to a new conversation from another device while this one was away.
    const stateFile = path.join(home.userData, 'remote-state.json');
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as { offlineQueue: Record<string, { entries: Array<{ conversationId: string | null }> }> };
    const panels = Object.values(state.offlineQueue);
    expect(panels).toHaveLength(1);
    panels[0]!.entries[0]!.conversationId = ELSEWHERE;
    fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);

    target.proxy.restore();
    const { app } = await launch(env);
    let moved: Page | undefined;
    await expect.poll(async () => {
      for (const page of app.windows().filter((candidate) => !candidate.isClosed() && candidate.url().includes('/panel/'))) {
        if (await chip(page, 'Meant for the old conversation').count() > 0) moved = page;
      }
      return moved !== undefined;
    }, { timeout: 120_000 }).toBe(true);
    const notSent = chip(moved!, 'Meant for the old conversation');
    await expect(notSent).toHaveAttribute('data-status', 'notSent', { timeout: 120_000 });
    await expect(notSent).toContainText(NOT_SENT);
    await expect(notSent.getByTestId('held-message-copy')).toBeVisible();
    // never sent to the conversation the chat shows, nor to any other
    expect(sentTexts(stub)).toEqual(['Online first']);
    await expect(moved!.getByText('Echo: Meant for the old conversation', { exact: true })).toHaveCount(0);
    await notSent.getByTestId('held-message-discard').click();
    await expect(chips(moved!)).toHaveCount(0);
    const [saved] = await remoteHosts(app);
    await shutdownHostDaemon(app, saved!.hostId, target.fixture);
  } finally {
    await stub.close();
  }
});
