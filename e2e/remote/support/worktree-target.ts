import type { ElectronApplication } from '@playwright/test';
import { sendPrompt } from '../../desktop/support/loopback-agent';
import { awaitTurnEnd } from '../../desktop/support/ui';
import { optIn } from '../../desktop/support/worktree-chat';
import { expect } from './remote';
import { TARGET_HOME, TARGET_USER, type SshdFixture } from './sshd';

// Git repositories and chat worktrees on the SSH target, for the remote worktree chat specs.

/** A git repository at `folder` on the target, with one commit, so its chats can opt into a worktree. */
export async function targetRepo(fixture: Pick<SshdFixture, 'sh'>, folder: string): Promise<void> {
  await fixture.sh([
    "git config --global user.name 'E2E Dev'",
    'git config --global user.email dev@prod-1.invalid',
    `git init -q -b main '${folder}'`,
    `cd '${folder}'`,
    'mkdir src && echo one > src/a.txt && git add -A && git commit -q -m init',
  ].join(' && '), TARGET_USER);
}

export interface TargetWorktreeRecord {
  readonly id: string;
  readonly kind: 'chat' | 'adopted';
  readonly projectPath?: string;
  readonly worktreeRoot: string;
  readonly workingFolder: string;
  readonly branch?: string;
  readonly deletedAt?: number;
}

/** The target's worktree registry records (core's registry.json). */
export async function targetRegistry(fixture: Pick<SshdFixture, 'sh'>): Promise<TargetWorktreeRecord[]> {
  const text = await fixture.sh(`f=${TARGET_HOME}/.damocles/worktrees/registry.json; [ -f "$f" ] && cat "$f" || true`, TARGET_USER);
  return text.trim() === '' ? [] : (JSON.parse(text) as { records?: TargetWorktreeRecord[] }).records ?? [];
}

/**
 * Opts a new chat of the selected project into a worktree, runs one turn there, and resolves the worktree's live record. The
 * project must have no other live chat worktree.
 */
export async function targetWorktreeChat(app: ElectronApplication, fixture: Pick<SshdFixture, 'sh'>, projectPath: string, prompt: string): Promise<TargetWorktreeRecord> {
  const tab = await optIn(app);
  await sendPrompt(tab, prompt);
  await expect(tab.getByText(`Echo: ${prompt}`, { exact: true })).toBeVisible({ timeout: 60_000 });
  await awaitTurnEnd(tab);
  const live = (await targetRegistry(fixture)).filter((record) => record.kind === 'chat' && record.projectPath === projectPath && record.deletedAt === undefined);
  expect(live).toHaveLength(1);
  return live[0]!;
}

/** Commits one file on the worktree's branch. */
export async function commitOnTarget(fixture: Pick<SshdFixture, 'sh'>, record: TargetWorktreeRecord): Promise<void> {
  await fixture.sh(`cd '${record.workingFolder}' && echo b > b.txt && git add -A && git commit -q -m "Add b"`, TARGET_USER);
}

/**
 * Lands the worktree's branch on the project folder's branch: with a merge commit, or as one squashed commit that leaves the
 * branch no ancestor of it.
 */
export async function landOnTarget(fixture: Pick<SshdFixture, 'sh'>, projectPath: string, record: TargetWorktreeRecord, how: 'merge' | 'squash' = 'merge'): Promise<void> {
  await fixture.sh([
    `cd '${projectPath}'`,
    how === 'merge'
      ? `git merge -q --no-ff -m "Merge the worktree" '${record.branch!}'`
      : `git merge -q --squash '${record.branch!}' && git commit -q -m "Squash the worktree"`,
  ].join(' && '), TARGET_USER);
}

/** Commits one file on the worktree's branch, then lands the branch on main in the project folder, as landOnTarget does. */
export async function mergeOnTarget(fixture: Pick<SshdFixture, 'sh'>, projectPath: string, record: TargetWorktreeRecord, how: 'merge' | 'squash' = 'merge'): Promise<void> {
  await commitOnTarget(fixture, record);
  await landOnTarget(fixture, projectPath, record, how);
}
