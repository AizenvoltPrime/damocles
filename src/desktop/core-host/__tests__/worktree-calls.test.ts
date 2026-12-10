import { describe, expect, it } from 'vitest';
import type { ChatWorktreeRecord, WorktreeRegistry } from '../../../core/worktrees/registry';
import type { ChatRepository, ForgeRepository } from '../../../shared/forge/tools';
import { createFinishHolds, worktreeCalls } from '../worktrees';

// The repository a chat worktree belongs to as the Git hosting tier matches it, read from the worktree's own folder.
describe("worktrees.call's forgeRepository", () => {
  // a project two levels below its repository's top level
  const record: ChatWorktreeRecord = { id: 'w1', kind: 'chat', projectPath: '/r/packages/app', repositoryRoot: '/r', worktreeRoot: '/w/w1', workingFolder: '/w/w1/packages/app', branch: 'damocles/fix', index: 1, baseCommit: 'a'.repeat(40), createdAt: 1 };
  const repository: ForgeRepository = { projectPath: '/r/packages/app', project: 'app', endpoints: [{ remote: 'origin', fetch: { protocol: 'https', host: 'github.com', path: 'acme/app.git', aliasResolved: false } }], pushRemote: 'origin', branch: 'damocles/fix' };
  const callsReading = (answer: ChatRepository, folders: string[]) => worktreeCalls({
    registry: { get: (id: string) => (id === record.id ? record : undefined) } as unknown as WorktreeRegistry,
    git: () => undefined,
    isTrusted: () => true,
    projectRepository: async (projectPath) => projectPath,
    holds: createFinishHolds(),
    patchIds: new Map(),
    repository: async (folder) => {
      folders.push(folder);
      return answer;
    },
    log: () => undefined,
  });

  it('reads the worktree\'s working folder, wherever its project sits in the repository', async () => {
    const folders: string[] = [];
    expect(await callsReading({ ok: true, repository }, folders).forgeRepository('w1')).toEqual({ kind: 'repository', repository });
    expect(folders).toEqual(['/w/w1/packages/app']);
  });

  it('answers pending while the projects still load, and none when the repository cannot be read', async () => {
    expect(await callsReading({ ok: false, text: 'loading', pending: true }, []).forgeRepository('w1')).toEqual({ kind: 'pending' });
    expect(await callsReading({ ok: false, text: 'untrusted' }, []).forgeRepository('w1')).toEqual({ kind: 'none' });
  });
});

// Main renders a refusal core throws (worktrees.call) in its own language, so it crosses as Damocles' text, not English.
describe("worktrees.call's own refusals", () => {
  const calls = worktreeCalls({
    registry: { get: () => undefined } as unknown as WorktreeRegistry,
    git: () => undefined,
    isTrusted: () => true,
    projectRepository: async (projectPath) => projectPath,
    holds: createFinishHolds(),
    patchIds: new Map(),
    repository: async () => ({ ok: false, text: 'unused' }),
    log: () => undefined,
  });

  it('refuses without git in localized text', async () => {
    await expect(Promise.resolve().then(() => calls.options('/p'))).rejects.toMatchObject({ text: { message: 'Git was not found, so the worktree action cannot run.' } });
  });

  it('refuses a worktree that is gone in localized text', async () => {
    await expect(Promise.resolve().then(() => calls.uncommittedFiles('w1'))).rejects.toMatchObject({ text: { message: 'This worktree no longer exists.' } });
  });
});
