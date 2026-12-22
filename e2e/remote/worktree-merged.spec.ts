import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { logBeforeQuit } from '../desktop/support/app';
import { readyOverlay } from '../desktop/support/overlay';
import { shellPage } from '../desktop/support/shell';
import { clickRevealed, listChats } from '../desktop/support/shell-ui';
import { deleteDialog, groupHeader } from '../desktop/support/worktree-chat';
import { shutdownHostDaemon } from './support/daemon-teardown';
import { CURRENT_PACKAGE, daemonFeatures, daemonVersions, installOlderServer, OLD } from './support/older-server';
import { addHost, expect, openRemoteFolder, remoteEnv, remoteProjectKey, SSH_TAG, test } from './support/remote';
import { targetCoreLog } from './support/remote-runs';
import { TARGET_HOME, TARGET_USER, type SshdFixture } from './support/sshd';
import { startTargetStub } from './support/target-agent';
import { commitOnTarget, landOnTarget, mergeOnTarget, targetRepo, targetWorktreeChat } from './support/worktree-target';

// A remote chat worktree's merged line: the host's core publishes the merge facts (worktreeMerge) and serves the squash check
// only when its daemon lists 'worktrees.merged', and main shows "Merged into {base} · Clean up…" from them (docs/invariants.md
// "Worktree chats").

const REPO = `${TARGET_HOME}/acme`;
const FEATURE = 'worktrees.merged';
// main logs a merged check only when it fails
const MERGED_CHECK_FAILED = '[worktrees] merged check of';
// the dot's spacing is layout, not text
const MERGED_INTO_MAIN = /^Merged into main\s*·\s*Clean up…$/;

const mergedLine = (shell: Page, worktreeId: string): Locator => groupHeader(shell, worktreeId).getByTestId('chat-group-merged');
// src/desktop/core-host/worktrees.ts createMergePublisher's line, followed by the worktree ids it published
const PUBLISHED = '[worktrees] published the merge facts of ';

/** How many times the host's core published merge facts that name the worktree. */
async function factsPublished(fixture: Pick<SshdFixture, 'sh'>, worktreeId: string): Promise<number> {
  return (await targetCoreLog(fixture)).split('\n').filter((line) => line.includes(PUBLISHED) && line.slice(line.indexOf(PUBLISHED) + PUBLISHED.length).trim().split(', ').includes(worktreeId)).length;
}

async function publishedSince(fixture: Pick<SshdFixture, 'sh'>, worktreeId: string, before: number): Promise<void> {
  await expect.poll(() => factsPublished(fixture, worktreeId), { timeout: 60_000 }).toBeGreaterThan(before);
}

/** Resolves once main handled the core's next publish of the worktree's facts after `before` of them; checks out `branch` in REPO. */
async function factsReachedMain(app: ElectronApplication, fixture: Pick<SshdFixture, 'sh'>, key: string, worktreeId: string, before: number, branch: string): Promise<void> {
  await publishedSince(fixture, worktreeId, before);
  // core posts the facts before logging them and this checkout's folderTargets after, down one FIFO path main handles in order
  await fixture.sh(`git -C '${REPO}' checkout -q -b '${branch}'`, TARGET_USER);
  await expect.poll(async () => (await listChats(app, key)).projectFolder.branch, { timeout: 60_000 }).toBe(branch);
}

async function mergedOf(app: ElectronApplication, key: string, worktreeId: string): Promise<{ grouped: boolean; merged: unknown }> {
  const group = (await listChats(app, key)).worktrees.find((entry) => entry.key === worktreeId);
  return { grouped: group !== undefined, merged: group?.merged ?? null };
}

test('a remote worktree merged into main on the host shows "Merged into main · Clean up…", and Clean up opens Delete saying so with its chats kept', { tag: SSH_TAG }, async ({ home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1');
  await targetRepo(fixture, REPO);
  const stub = await startTargetStub(home, fixture);
  try {
    const desktop = await launch({ env: remoteEnv(ssh, mirror) });
    const { app } = desktop;
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    const key = await openRemoteFolder(app, hostId, REPO);
    await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, REPO);
    const record = await targetWorktreeChat(app, fixture, REPO, 'Remote worktree chat');
    const shell = await shellPage(app);
    await expect(groupHeader(shell, record.id)).toBeVisible({ timeout: 60_000 });
    await factsReachedMain(app, fixture, key, record.id, 0, 'before-merge');
    expect(await mergedOf(app, key, record.id)).toEqual({ grouped: true, merged: null });
    await expect(mergedLine(shell, record.id)).toHaveCount(0);
    await fixture.sh(`git -C '${REPO}' checkout -q main`, TARGET_USER);

    await mergeOnTarget(fixture, REPO, record);
    await expect(mergedLine(shell, record.id)).toHaveText(MERGED_INTO_MAIN, { timeout: 60_000 });
    await expect(mergedLine(shell, record.id)).toHaveAttribute('data-via', 'merge');
    expect((await listChats(app, key)).worktrees.find((group) => group.key === record.id)?.merged).toEqual({ into: 'main', via: 'merge' });

    await groupHeader(shell, record.id).getByTestId('chat-group-clean-up').click();
    const dialog = deleteDialog(await readyOverlay(app));
    await expect(dialog.getByTestId('worktree-dialog-merged')).toHaveText('Merged into main');
    await expect(dialog.getByTestId('worktree-dialog-delete-branch')).toHaveAttribute('aria-checked', 'true');
    await expect(dialog.getByTestId('worktree-dialog-keep-chats')).toHaveAttribute('aria-checked', 'true');
    await dialog.getByTestId('worktree-dialog-cancel').click();
    await expect(dialog).toHaveCount(0);
    await shutdownHostDaemon(app, hostId, fixture);
    // main's sink writes a line on a later turn and every pending one at will-quit, so an absence is read after the quit
    await desktop.close();
    expect(logBeforeQuit(home)).not.toContain(MERGED_CHECK_FAILED);
  } finally {
    await stub.close();
  }
});

test('a remote worktree squash-merged into main on the host, with no Git hosting account, shows "Merged into main · Clean up…" by the host\'s squash check', { tag: SSH_TAG }, async ({ home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1');
  await targetRepo(fixture, REPO);
  const stub = await startTargetStub(home, fixture);
  try {
    const desktop = await launch({ env: remoteEnv(ssh, mirror) });
    const { app } = desktop;
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    const key = await openRemoteFolder(app, hostId, REPO);
    await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, REPO);
    const record = await targetWorktreeChat(app, fixture, REPO, 'Squashed worktree chat');
    const shell = await shellPage(app);
    await expect(groupHeader(shell, record.id)).toBeVisible({ timeout: 60_000 });
    await factsReachedMain(app, fixture, key, record.id, 0, 'before-merge');
    expect(await mergedOf(app, key, record.id)).toEqual({ grouped: true, merged: null });
    await expect(mergedLine(shell, record.id)).toHaveCount(0);
    await fixture.sh(`git -C '${REPO}' checkout -q main`, TARGET_USER);

    await mergeOnTarget(fixture, REPO, record, 'squash');
    // no merge commit: main does not contain the branch, so only the squash check can say it landed
    expect((await fixture.sh(`git -C '${REPO}' merge-base --is-ancestor '${record.branch!}' main && echo contained || echo apart`, TARGET_USER)).trim()).toBe('apart');
    await expect(mergedLine(shell, record.id)).toHaveText(MERGED_INTO_MAIN, { timeout: 60_000 });
    await expect(mergedLine(shell, record.id)).toHaveAttribute('data-via', 'squash');
    expect((await listChats(app, key)).worktrees.find((group) => group.key === record.id)?.merged).toEqual({ into: 'main', via: 'squash' });
    await shutdownHostDaemon(app, hostId, fixture);
    await desktop.close();
    expect(logBeforeQuit(home)).not.toContain(MERGED_CHECK_FAILED);
  } finally {
    await stub.close();
  }
});

test('a daemon without worktrees.merged shows no merged line for a worktree merged on the host, and main logs no failed merged check', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1');
  await targetRepo(fixture, REPO);
  // this tree's package as an older build whose daemon does not list the feature
  await installOlderServer(fixture, CURRENT_PACKAGE, { version: OLD, withoutFeature: FEATURE });
  const stub = await startTargetStub(home, fixture);
  try {
    const desktop = await launch({ env: { ...remoteEnv(ssh, mirror), DAMOCLES_E2E_APP_VERSION: OLD } });
    const { app } = desktop;
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    const key = await openRemoteFolder(app, hostId, REPO);
    await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, REPO);
    expect(await daemonVersions(fixture)).toEqual([OLD]);
    expect(await daemonFeatures(fixture, OLD)).not.toContain(FEATURE);
    const record = await targetWorktreeChat(app, fixture, REPO, 'Older daemon worktree chat');
    const shell = await shellPage(app);
    await expect(groupHeader(shell, record.id)).toBeVisible({ timeout: 60_000 });
    // each publish follows a change of the facts, so once the commit's is logged the next one is the merge's
    await publishedSince(fixture, record.id, 0);
    const beforeCommit = await factsPublished(fixture, record.id);
    await commitOnTarget(fixture, record);
    await publishedSince(fixture, record.id, beforeCommit);
    const beforeMerge = await factsPublished(fixture, record.id);
    await landOnTarget(fixture, REPO, record);
    await factsReachedMain(app, fixture, key, record.id, beforeMerge, 'after-merge');

    // the delete dialog reads the host's git when it opens: the branch is in main, with no merged line from that daemon
    const group = groupHeader(shell, record.id);
    await clickRevealed(group, group.getByTestId('chat-group-delete'));
    const dialog = deleteDialog(await readyOverlay(app));
    await expect(dialog.getByTestId('worktree-dialog-delete-branch')).toHaveAttribute('aria-checked', 'true');
    await expect(dialog.getByTestId('worktree-dialog-merged')).toHaveCount(0);
    await dialog.getByTestId('worktree-dialog-cancel').click();
    await expect(dialog).toHaveCount(0);
    expect(await mergedOf(app, key, record.id)).toEqual({ grouped: true, merged: null });
    await expect(groupHeader(shell, record.id)).toBeVisible();
    await expect(mergedLine(shell, record.id)).toHaveCount(0);
    await shutdownHostDaemon(app, hostId, fixture);
    await desktop.close();
    const log = logBeforeQuit(home);
    expect(log).not.toContain(MERGED_CHECK_FAILED);
    expect(log).not.toMatch(/worktreeMerge|squashMerged/);
  } finally {
    await stub.close();
  }
});
